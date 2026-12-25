import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS_SECTIONS } from "@/components/docs/sections";
import { parseIssueSearch } from "@/lib/issues";
import { parseLogQuery } from "@/lib/log-query";
import { EVENT_DIALECT, parseSearch } from "@/lib/search-query";
import SearchDoc from "./search/page";

/**
 * The Search docs: listed after the API, and every term they show reads
 * in the areas they say it does.
 */

function html() {
  return renderToStaticMarkup(SearchDoc() as React.ReactElement)
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">");
}

describe("the Search docs' reach", () => {
  it("lists Search language after the API and the MCP", () => {
    const open = DOCS_SECTIONS.map((s) => s.href);
    expect(open.indexOf("/docs/search")).toBe(open.indexOf("/docs/agents") + 1);
    expect(open.indexOf("/docs/logs")).toBeLessThan(open.indexOf("/docs/api"));
  });
});

describe("the Search page", () => {
  it("shows terms that read in all three areas", () => {
    const page = html();
    const written = [...page.matchAll(/<td><code>([^<]*)<\/code><\/td><td>/g)]
      .map((m) => m[1])
      .filter((w) => !w.includes(":,") && !w.startsWith("Words"));
    expect(written.length).toBeGreaterThan(10);
    for (const cell of written)
      for (const term of cell.split(/, (?=\S)/)) {
        const q = term.replace(/^key:/, "route:");
        expect(parseLogQuery(q).ok, `logs ${q}`).toBe(true);
        expect(parseSearch(q, EVENT_DIALECT).ok, `events ${q}`).toBe(true);
        expect(parseIssueSearch(q).error, `issues ${q}`).toBeNull();
      }
    expect(page).toContain("A search is at most 2,000 characters in Logs");
    expect(page).toContain("30 terms, each value of a list counting as one");
  });
});
