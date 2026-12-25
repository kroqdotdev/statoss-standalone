import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

/*
 * The dashboard, the sign-in pages and the OAuth consent page must not be
 * framed by another site. Next matches a header's source by pattern, and
 * "/login" alone leaves "/login/sso" open, so this walks the pages.
 */

/** Whether a Next header source ("/x", "/x/:path*") matches a path. */
function matches(source: string, path: string): boolean {
  const rest = "/:path*";
  const open = source.endsWith(rest);
  const base = (open ? source.slice(0, -rest.length) : source).replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&",
  );
  return new RegExp(`^${base}${open ? "(?:/.*)?" : ""}$`).test(path);
}

/** The paths of the pages under a folder, route groups and dynamic segments resolved. */
function pagePaths(dir: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (!statSync(full).isDirectory()) {
      if (name === "page.tsx") found.push(prefix === "" ? "/" : prefix);
      continue;
    }
    const segment = /^\[.+\]$/.test(name) ? "x" : name;
    found.push(...pagePaths(full, `${prefix}/${segment}`));
  }
  return found;
}

describe("the frame headers", () => {
  it("deny framing on every page of the sign-in group, and on the dashboard", async () => {
    const rules = await nextConfig.headers!();
    const denied = (path: string) =>
      rules.some(
        (r) =>
          matches(r.source, path) &&
          r.headers.some(
            (h) => h.key === "X-Frame-Options" && h.value === "DENY",
          ),
      );
    const pages = pagePaths("src/app/(auth)");
    expect(pages).toEqual(
      expect.arrayContaining(["/login/sso", "/invite/x", "/oauth/authorize"]),
    );
    for (const path of pages) expect(denied(path), path).toBe(true);
    for (const path of [
      "/login",
      "/login/two-factor",
      "/invite/abc",
      "/app/p1",
    ])
      expect(denied(path), path).toBe(true);
    // Status pages and the rest of the site stay embeddable.
    for (const path of ["/", "/pricing", "/s/acme", "/loginx", "/invitex"])
      expect(denied(path), path).toBe(false);
  });
});
