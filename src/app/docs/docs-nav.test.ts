import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { apiSections } from "@/components/docs/ApiReference";
import { DocNext } from "@/components/docs/DocNext";
import {
  DOCS_BLURBS,
  DOCS_GROUPS,
  DOCS_SECTIONS,
  isCurrent,
} from "@/components/docs/sections";
import { installationLlms } from "@/lib/help-index";
import { SOURCE_LABELS } from "@/lib/import";

/**
 * The docs' navigation: every entry points at a page that exists, every page
 * is in it, every link between the docs reaches a page and a heading that
 * are there, and nothing in them is about the hosted service that was.
 */

const here = import.meta.dirname;

const path = vi.hoisted(() => ({ current: "/docs" }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  usePathname: () => path.current,
}));

/** Where the page for a docs address lives. */
function pageFile(href: string): string {
  const [pathname] = href.split("#");
  return join(here, pathname.replace(/^\/docs\/?/, ""), "page.tsx");
}

/** Every docs address with a page of its own. */
function pagesOnDisk(): string[] {
  const found = ["/docs"];
  for (const entry of readdirSync(here, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(join(here, entry.name, "page.tsx")))
      found.push(`/docs/${entry.name}`);
  }
  return found;
}

/** The ids a page's headings carry, as written, or as the API reference builds them. */
function idsOf(file: string): string {
  const text = readFileSync(file, "utf8");
  return file === pageFile("/docs/api")
    ? `${text} ${apiSections()
        .map((s) => `id="${s.id}"`)
        .join(" ")}`
    : text;
}

describe("the docs navigation", () => {
  const entries = DOCS_GROUPS.flatMap((g) => g.sections);

  it("points every entry at a page that exists", () => {
    expect(entries.length).toBeGreaterThan(10);
    for (const entry of entries)
      expect(existsSync(pageFile(entry.href)), entry.href).toBe(true);
  });

  it("lists every page once, and every entry has a one-line blurb", () => {
    const hrefs = entries.map((e) => e.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
    expect([...hrefs].sort()).toEqual(pagesOnDisk().sort());
    for (const href of hrefs.filter((h) => h !== "/docs"))
      expect(DOCS_BLURBS[href], href).toBeTruthy();
    expect(DOCS_SECTIONS.map((s) => s.href)).toEqual(hrefs);
  });

  it("has a page for running the server", () => {
    const running = DOCS_GROUPS.find((g) => g.title === "Running StatOSS");
    expect(running?.sections.map((s) => s.href)).toEqual([
      "/docs/settings",
      "/docs/probers",
      "/docs/clickhouse",
      "/docs/backup",
    ]);
  });

  it("starts with the overview and ends with the search language", () => {
    expect(DOCS_SECTIONS[0].href).toBe("/docs");
    expect(DOCS_SECTIONS.at(-1)?.href).toBe("/docs/search");
  });

  it("reads the overview as current only on its own address", () => {
    expect(isCurrent("/docs", "/docs")).toBe(true);
    expect(isCurrent("/docs", "/docs/checks")).toBe(false);
    expect(isCurrent("/docs/logs", "/docs/send-logs")).toBe(false);
    expect(isCurrent("/docs/api", "/docs/api")).toBe(true);
  });
});

describe("links in the docs", () => {
  /** Every href="/docs..." in a page, and every link in a Start block. */
  const links = [
    ...pagesOnDisk().flatMap((page) =>
      [
        ...readFileSync(pageFile(page), "utf8").matchAll(
          /href="(\/docs[^"]*)"/g,
        ),
      ].map((m) => ({ from: page, href: m[1] })),
    ),
    ...DOCS_GROUPS.flatMap((g) =>
      (g.start?.steps ?? [])
        .flat()
        .flatMap((part) =>
          typeof part === "string" ? [] : [{ from: g.title, href: part.href }],
        ),
    ),
  ];

  it("reach a page and a heading that are there", () => {
    expect(links.length).toBeGreaterThan(40);
    for (const { from, href } of links) {
      const file = pageFile(href);
      expect(existsSync(file), `${from} -> ${href}`).toBe(true);
      const [, id] = href.split("#");
      if (!id) continue;
      const text = idsOf(file);
      // The settings tables' anchors are built from the group names.
      const built =
        href.startsWith("/docs/settings#") &&
        [
          "general",
          "checks",
          "alerts-and-incidents",
          "history",
          "limits",
          "errors-and-logs",
        ].includes(id);
      expect(
        built || text.includes(`id="${id}"`) || text.includes(`id: "${id}"`),
        `${from} -> ${href}`,
      ).toBe(true);
    }
  });

  it("never point at the pages of the hosted service", () => {
    for (const { from, href } of links)
      expect(href, from).not.toMatch(/\/docs\/plans/);
    for (const page of pagesOnDisk()) {
      const text = readFileSync(pageFile(page), "utf8");
      expect(text, page).not.toMatch(
        /statoss\.com|\bHobby\b|\/support\b|\/pricing|\/changelog/,
      );
      expect(text, page).not.toMatch(/\bon Pro\b|\bPro plan\b|\bFree plan\b/i);
    }
  });
});

describe("the Next link", () => {
  const html = (current: string) => {
    path.current = current;
    return renderToStaticMarkup(DocNext({ sections: DOCS_SECTIONS }));
  };

  it("follows the sidebar's order", () => {
    const at = DOCS_SECTIONS.findIndex((s) => s.href === "/docs/settings");
    const next = DOCS_SECTIONS[at + 1];
    const out = html("/docs/settings");
    expect(out).toContain(`href="${next.href}"`);
    expect(out).toContain(next.label);
  });

  it("is left off the overview, the last page and a page the sidebar does not list", () => {
    expect(html("/docs")).toBe("");
    expect(html(DOCS_SECTIONS.at(-1)!.href)).toBe("");
    expect(html("/docs/nowhere")).toBe("");
  });
});

describe("the installation's llms.txt", () => {
  const text = installationLlms("https://status.example.org");

  it("lists every docs page at this server's address", () => {
    for (const s of DOCS_SECTIONS)
      expect(text).toContain(`(https://status.example.org${s.href})`);
    expect(text).toContain("https://status.example.org/api/v1/openapi.json");
    expect(text).not.toContain("statoss.com");
  });
});

describe("the importer list", () => {
  /** UptimeRobot, Better Stack, Statuspage and CSV: what lib/import.ts reads. */
  const importers = [
    ...new Set(
      Object.values(SOURCE_LABELS).map((label) =>
        label.replace(/ (components|incidents)$/, ""),
      ),
    ),
  ];

  it("is the one the docs name", () => {
    expect(importers).toEqual([
      "UptimeRobot",
      "Better Stack",
      "Statuspage",
      "CSV",
    ]);
    const files = {
      docs: readFileSync(pageFile("/docs/import"), "utf8"),
      blurb: DOCS_BLURBS["/docs/import"],
    };
    for (const [where, text] of Object.entries(files))
      for (const name of importers) expect(text, where).toContain(name);
  });
});
