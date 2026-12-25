import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DOCS_SECTIONS } from "@/components/docs/sections";
import { setting } from "@/lib/settings";

/** The logs docs: what they say matches intake and the senders. */

/** A page's HTML, entities read back. */
function html(page: () => unknown) {
  return renderToStaticMarkup(page() as React.ReactElement)
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"');
}

describe("the logs docs' reach", () => {
  it("lists both pages in the sidebar for everyone", () => {
    expect(DOCS_SECTIONS.map((s) => s.href)).toEqual(
      expect.arrayContaining(["/docs/logs", "/docs/send-logs"]),
    );
  });
});

describe("the Logs page", () => {
  it("says only the SDKs and the Collector wait out a 429, and what a request may hold", async () => {
    const page = html((await import("./logs/page")).default);
    expect(page).toContain(
      "A 429 or 503 carries Retry-After; the SDKs and the Collector wait and send again.",
    );
    expect(page).not.toMatch(/drains wait/);
    expect(page).toContain("Lines past its first 5,000 are rejected.");
    expect(page).toContain("with its size in bytes as");
    expect(page).toContain("no line in W minutes<");
    expect(page).not.toContain("heartbeat");
    expect(page).toContain(
      `${(setting("logsMaxDailyMegabytes") / 1024).toLocaleString("en")} GiB`,
    );
    expect(page).not.toMatch(/add-on|\$\d/);
  });
});

describe("the Send logs page", () => {
  it("answers as intake does", async () => {
    const page = html((await import("./send-logs/page")).default);
    const row = (status: string) =>
      new RegExp(`<code>${status}</code></td><td>([^<]*)</td>`).exec(page)?.[1];
    expect(row("200")).toBe(
      'Read. /logs answers {"accepted", "rejected"}; lines past the first 5,000 are rejected.',
    );
    expect(row("401")).toBe("No key.");
    expect(row("403")).toBe(
      "Not a live key, or logs are off for the app's team.",
    );
    expect(row("413")).toBe("Over 8 MiB, before or after decompression.");
    expect(page).toContain("sentry_sdk.logger.info(");
    expect(page).not.toContain("from sentry_sdk import logger");
  });
});
