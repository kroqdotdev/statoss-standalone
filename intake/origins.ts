import type { IncomingHttpHeaders } from "node:http";

/**
 * Where a request says it comes from, for the allowed websites of a key.
 * A browser names the page's
 * site in Origin on a cross-origin POST, and in Referer when it sends no
 * Origin; a server SDK sends neither. A key with a non-empty list refuses
 * the request that names a host not on it, and takes the request that
 * names none: the check keeps other websites' scripts from using a public
 * browser key, and does not stop a script that leaves the headers out.
 * The rate of the key and the app's share of the team's month are what
 * hold then.
 *
 * Entries are host names, lower case, with an optional leading `*.`:
 * `example.com` is that host alone, `*.example.com` any host below it,
 * not `example.com` itself. Ports and paths are not looked at.
 */

/** The host a header value names; null when it names none that can be told. */
export function hostOf(value: string): string | null {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/\.$/, "");
    return host === "" ? null : host;
  } catch {
    return null;
  }
}

function first(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value)?.trim() ?? "";
}

/**
 * The website a request names: its Origin, else its Referer.
 * `undefined` when it names none (a server); `null` when it names one that
 * has no host to compare, such as `Origin: null` of a sandboxed frame or a
 * file, or a value that is not a URL.
 */
export function requestHost(
  headers: IncomingHttpHeaders,
): string | null | undefined {
  const origin = first(headers.origin);
  if (origin !== "") return hostOf(origin);
  const referer = first(headers.referer);
  if (referer !== "") return hostOf(referer);
  return undefined;
}

/** Whether `host` is on the list: an exact entry, or below a `*.` entry. */
export function hostAllowed(list: readonly string[], host: string): boolean {
  for (const entry of list) {
    if (entry === "*" || entry === host) return true;
    if (
      entry.startsWith("*.") &&
      host.length > entry.length - 1 &&
      host.endsWith(entry.slice(1))
    )
      return true;
  }
  return false;
}

/** Whether a request may use a key that allows only `list`; an empty list allows any. */
export function originAllowed(
  list: readonly string[],
  headers: IncomingHttpHeaders,
): boolean {
  if (list.length === 0) return true;
  const host = requestHost(headers);
  if (host === undefined) return true;
  return host !== null && hostAllowed(list, host);
}

/** The list as the snapshot holds it: lower case, trimmed, none empty. */
export function readOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v !== "");
}
