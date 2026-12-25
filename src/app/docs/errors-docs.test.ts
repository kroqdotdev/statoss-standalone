import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS_BLURBS, DOCS_SECTIONS } from "@/components/docs/sections";
import { ingestHost, PLATFORMS } from "@/lib/apps";
import { setting } from "@/lib/settings";

/**
 * The errors docs: in the sidebar and the index before the API, with the
 * server's limits read from its settings.
 */

/** A page's HTML, entities read back. */
async function html(load: () => Promise<{ default: () => unknown }>) {
  const page = (await load()).default;
  return renderToStaticMarkup(page() as React.ReactElement)
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

describe("the errors docs' reach", () => {
  it("lists both pages before the API, with a line each", () => {
    const hrefs = DOCS_SECTIONS.map((s) => s.href);
    const api = hrefs.indexOf("/docs/api");
    expect(hrefs.indexOf("/docs/errors")).toBeGreaterThan(-1);
    expect(hrefs.indexOf("/docs/errors")).toBeLessThan(api);
    expect(hrefs.indexOf("/docs/send-errors")).toBeLessThan(api);
    expect(DOCS_BLURBS["/docs/errors"]).toBeTruthy();
    expect(DOCS_BLURBS["/docs/send-errors"]).toBeTruthy();
  });
});

describe("the Errors page", () => {
  it("reads the errors a month and how long they are kept from the settings", async () => {
    const page = await html(() => import("./errors/page"));
    expect(page).toContain(
      `${setting("errorsPerMonth").toLocaleString("en")} errors and messages a month, kept ${setting("errorRetentionDays")} days`,
    );
    expect(page).not.toMatch(/\b(Hobby|Pro|Free) plan|on Pro\b/);
  });
});

describe("the Send errors page", () => {
  it("shows every platform the setup page offers, the DSN a placeholder", async () => {
    const page = await html(() => import("./send-errors/page"));
    const dsn = `https://<key>@${ingestHost()}/<app number>`;
    expect(page).toContain(dsn);
    for (const p of PLATFORMS) expect(page).toContain(p.install);
    expect(page).toContain("pip install statoss");
    expect(page).not.toMatch(/["']DSN["']/);
  });
});
