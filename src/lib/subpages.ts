/**
 * The pages under a status page: one incident at /incidents/<id>, and the
 * history at /history. Shared by the proxy, which lets a page's own host
 * serve them, and the unlock form, which sends a visitor back to one.
 */

/** An incident id as it can appear in an address. */
export const INCIDENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** One incident's page, from the page's root. */
export const INCIDENT_PATH = /^\/incidents\/[A-Za-z0-9_-]{1,64}$/;

/** The path when it names a page under a status page, or "" for the page itself. */
export function subpagePath(value: unknown): string {
  if (typeof value !== "string") return "";
  return value === "/history" || INCIDENT_PATH.test(value) ? value : "";
}
