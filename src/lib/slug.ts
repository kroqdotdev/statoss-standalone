/*
 * A page's address under the server's own. Imported by forms in the
 * browser, so it imports nothing.
 */

/** Names that would collide with the app's own routes. */
const RESERVED = new Set([
  "app",
  "api",
  "www",
  "mail",
  "admin",
  "status",
  "host",
  "login",
  "signup",
  "s",
  "static",
  "assets",
  "help",
  "docs",
  "blog",
  "support",
  "billing",
  "noreply",
  "alerts",
  "postmaster",
  "edge",
]);

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])?$/;

/** Lowercases and strips anything that cannot be in a hostname label. */
export function normalizeSlug(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function slugProblem(slug: string): string | null {
  if (slug.length < 3) return "Use at least 3 characters.";
  if (!SLUG_PATTERN.test(slug))
    return "Use lowercase letters, digits and hyphens. Start and end with a letter or digit.";
  if (RESERVED.has(slug)) return "That name is reserved. Pick another.";
  return null;
}
