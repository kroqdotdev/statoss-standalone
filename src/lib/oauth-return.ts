/*
 * The consent page again after signing in or signing up. Shared by the
 * consent page, the login and sign-up pages and their forms, so it imports
 * nothing.
 */

export const AUTHORIZE_PATH = "/oauth/authorize";

/**
 * The consent page for a carried authorization request, or null. Only the
 * query is carried and the path is always ours, so the value cannot send
 * anyone elsewhere.
 */
export function oauthReturn(value: unknown): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  if (typeof v !== "string" || v === "" || v.length > 4000) return null;
  const params = new URLSearchParams(v);
  if (!params.get("client_id")) return null;
  return `${AUTHORIZE_PATH}?${params.toString()}`;
}

/** The query of a consent page path from oauthReturn, as the pages carry it. */
export function oauthQuery(path: string): string {
  return path.slice(path.indexOf("?") + 1);
}

/** The `oauth=...` pair that carries a consent page path in a query string. */
export function oauthParam(path: string): string {
  return `oauth=${encodeURIComponent(oauthQuery(path))}`;
}

/** The login page, coming back to this authorization request. */
export function loginForOAuth(query: string): string {
  return `/login?oauth=${encodeURIComponent(query)}`;
}

/** The sign-up page, coming back to this authorization request. */
export function signupForOAuth(query: string): string {
  return `/signup?oauth=${encodeURIComponent(query)}`;
}
