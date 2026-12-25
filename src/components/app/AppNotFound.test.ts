import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppNotFound } from "./AppNotFound";

const at = vi.hoisted(() => ({ path: "/app/missing" }));
vi.mock("next/navigation", () => ({ usePathname: () => at.path }));

const page = (scope: "page" | "incident", path: string) => {
  at.path = path;
  return renderToStaticMarkup(createElement(AppNotFound, { scope }));
};

describe("AppNotFound", () => {
  it("sends a missing status page back to the list of projects, from any of its addresses", () => {
    for (const path of [
      "/app/nowhere",
      "/app/p1/monitors",
      "/app/p1/incidents",
      "/app/p1/settings",
      "/app/p1/incidents/i1",
    ]) {
      const html = page("page", path);
      expect(html).toContain("This status page was deleted or never existed.");
      expect(html).toContain('href="/app/projects"');
      expect(html).toContain("Your projects");
      expect(html).not.toContain("/app/p1");
    }
  });

  it("sends anything missing in the dashboard's own areas back to Now", () => {
    for (const path of [
      "/app/server/x",
      "/app/apps/a1",
      "/app/on-call",
      "/app/account/sso",
    ]) {
      const html = page("page", path);
      expect(html).toContain("Nothing is here.");
      expect(html).toContain('href="/app"');
      expect(html).not.toContain("status page");
    }
  });

  it("sends a missing incident back to the incidents of its page", () => {
    const html = page("incident", "/app/p1/incidents/i1");
    expect(html).toContain("This incident was deleted or never existed.");
    expect(html).toContain('href="/app/p1/incidents"');
    expect(html).toContain("Back to incidents");
  });
});
