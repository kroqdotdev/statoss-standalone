import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AlertRow } from "@/lib/on-call-views";
import { markOf } from "@/lib/app-mark";
import { AlertList, AlertMeta, alertFrom } from "./AlertList";

vi.mock("@/app/app/[pageId]/alerts/actions", () => ({
  actOnAlertFromMenu: () => undefined,
}));
vi.mock("./AlertForms", () => ({ AlertActions: () => null }));

const T = Date.UTC(2026, 9, 11, 12);

const row = (over: Partial<AlertRow>): AlertRow => ({
  id: "a1",
  pageId: "p1",
  number: 1,
  status: "triggered",
  severity: "error",
  summary: "WEB-1: TypeError",
  affected: null,
  from: "New and regressed issues",
  count: 1,
  createdAt: T,
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  resolvedBy: null,
  ackUntil: null,
  snoozed: false,
  held: false,
  inSummary: null,
  groupedInto: null,
  grouped: 0,
  ...over,
});

const meta = (over: Partial<AlertRow>) =>
  renderToStaticMarkup(createElement(AlertMeta, { row: row(over), now: T }));

describe("the line under an alert", () => {
  it("says what a held alert waits for", () => {
    expect(meta({ held: true })).toContain(
      "Held until the maintenance window ends.",
    );
    expect(meta({ inSummary: "next" })).toContain("In the next summary.");
    expect(meta({ inSummary: "sent" })).toContain("Sent in a summary.");
  });

  it("says nothing of a summary for an alert that went out on its own", () => {
    const html = meta({});
    expect(html).not.toContain("summary.");
    expect(html).not.toContain("Held until");
  });
});

describe("where an alert came from", () => {
  it("says the source and the page", () => {
    expect(alertFrom("Grafana", "Shop EU")).toBe("From Grafana on Shop EU");
    expect(alertFrom("Grafana", "Shop EU", null)).toBe(
      "From Grafana on Shop EU",
    );
    expect(alertFrom("Monitor Checkout", "Shop EU", "Shop")).toBe(
      "From monitor Checkout on Shop EU",
    );
  });

  it("leaves the page out under a project of its name", () => {
    expect(alertFrom("Grafana", "Shop", "Shop")).toBe("From Grafana");
    expect(alertFrom("Monitor Checkout", "Shop", "Shop")).toBe(
      "From monitor Checkout",
    );
  });
});

describe("an alert's row", () => {
  const list = (pageName: string, project?: string) =>
    renderToStaticMarkup(
      createElement(AlertList, {
        rows: [
          {
            row: row({ from: "Grafana" }),
            pageName,
            project: project
              ? { name: project, mark: markOf(project, "teal") }
              : null,
            paging: null,
            incident: null,
          },
        ],
        now: T,
        empty: "Nothing open.",
      }),
    );

  it("says the source and the page with one project", () => {
    const html = list("Shop EU");
    expect(html).toContain("From Grafana on Shop EU, opened");
    expect(html).not.toContain("app-mark");
  });

  it("leads with the project's mark and name with several", () => {
    const html = list("Shop EU", "Shop");
    expect(html).toContain('data-letters="SH"');
    expect(html).toMatch(
      />Shop<\/span><\/span> From Grafana on Shop EU, opened/,
    );
  });

  it("does not say the page's name twice", () => {
    const html = list("Shop", "Shop");
    expect(html).toMatch(/>Shop<\/span><\/span> From Grafana, opened/);
    expect(html).not.toContain("on Shop");
  });
});
