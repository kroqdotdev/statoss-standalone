import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { apiSections } from "@/components/docs/ApiReference";
import { ACCESS_MS, REFRESH_MS } from "@/lib/oauth";
import AgentsDoc from "./agents/page";
import ApiDoc from "./api/page";

/**
 * The API page's contents: one entry per section of the reference, each
 * one there. MCP and agents: signing in with OAuth and Connected apps.
 */

describe("the API page's contents", () => {
  const page = renderToStaticMarkup(ApiDoc());
  const toc =
    /<nav aria-label="On this page"[^>]*>(.*?)<\/nav>/.exec(page)?.[1] ?? "";
  const linked = [...toc.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);

  it("lists every section of the reference", () => {
    const ids = apiSections().map((s) => s.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "apps",
        "issues",
        "events",
        "releases",
        "alert-rules",
        "dashboards",
        "views",
        "logs",
        "log-alerts",
        "on-call",
      ]),
    );
    for (const id of ids) expect(linked).toContain(id);
  });

  it("links only to what is on the page, each once", () => {
    expect(new Set(linked).size).toBe(linked.length);
    for (const id of linked) expect(page).toContain(`id="${id}"`);
  });

  it("points at signing in with OAuth", () => {
    expect(page).toContain('href="/docs/agents#sign-in"');
  });
});

describe("the MCP and agents page", () => {
  const page = renderToStaticMarkup(AgentsDoc()).replace(/<!-- -->/g, "");

  it("covers signing in and Connected apps, with the tokens' lifetimes", () => {
    expect(page).toContain('id="sign-in"');
    expect(page).toContain('id="connected-apps"');
    expect(page).toContain(
      ACCESS_MS === 60 * 60_000
        ? "renews its access every hour"
        : `renews its access every ${ACCESS_MS / 60_000} minutes`,
    );
    expect(page).toContain(
      `unused for ${REFRESH_MS / (24 * 60 * 60_000)} days signs in again`,
    );
  });
});
