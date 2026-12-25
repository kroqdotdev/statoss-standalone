/*
 * Where a sign-in goes once the second factor is given. Shared by the
 * server hook, the code page and the login form, so it imports nothing.
 */

const LOCAL = "http://local.invalid";

/**
 * A path on this site, as the browser will read it, or null. "/\evil.test"
 * and "/\t/evil.test" start with a slash but a browser takes them to
 * another host, so the value is parsed the way a browser parses it and
 * kept only if it stays here. The parsed path is what is returned, and
 * one that dot segments turned into "//evil.test" is refused too.
 */
export function localPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/")) return null;
  try {
    const url = new URL(value, LOCAL);
    if (url.origin !== LOCAL || url.pathname.startsWith("//")) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

/** The code page, then where the sign-in meant to go. */
export function twoFactorPath(next: string | null): string {
  const path = localPath(next);
  return path
    ? `/login/two-factor?next=${encodeURIComponent(path)}`
    : "/login/two-factor";
}
