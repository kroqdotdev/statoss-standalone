import { describe, expect, it } from "vitest";
import { planLines, show, type PlanAnswer } from "./plan.ts";

/** A row's settings as the server's effects carry them. */
function item(over: Record<string, unknown>): Record<string, unknown> {
  return {
    kept: true,
    label: null,
    color: null,
    severity: null,
    position: 0,
    hidden: false,
    mergedInto: null,
    ownerId: null,
    fieldType: null,
    unit: null,
    filterable: false,
    ...over,
  };
}

const PLAN: PlanAnswer = {
  handle: "h1",
  version: 3,
  summary: "Added the level payment-failed",
  confirm: true,
  effects: [
    {
      what: "level payment-failed",
      action: "added",
      before: null,
      after: item({ label: "Payment failed", severity: 18 }),
    },
    {
      what: "category billing",
      action: "changed",
      before: item({ kept: false, label: "Billing", position: 2 }),
      after: item({ label: "Payments", color: "plum", position: 2 }),
    },
    {
      what: "field route",
      action: "removed",
      before: item({ label: "Route", fieldType: "text", filterable: true }),
      after: null,
    },
    {
      what: 'rule When the logger is "payments": category billing',
      action: "added",
      before: null,
      after: {
        position: 0,
        subject: "logger",
        tagKey: null,
        match: "is",
        value: "payments",
        level: null,
        category: "billing",
      },
    },
    {
      what: 'rule When the logger is "auth": category auth',
      action: "changed",
      before: { position: 1, subject: "logger", value: "auth" },
      after: { position: 0, subject: "logger", value: "auth" },
    },
  ],
  warnings: [
    "3 issues keep the field route; it shows as seen again when events name it.",
  ],
};

describe("printing a plan", () => {
  it("shows each effect with its settings, then the warnings", () => {
    expect(planLines("web", PLAN)).toEqual([
      "Plan for web: 5 changes",
      "  added level payment-failed",
      '    label "Payment failed", severity 18',
      "  changed category billing",
      "    kept no -> yes",
      '    label "Billing" -> "Payments"',
      '    color none -> "plum"',
      "  removed field route",
      '    was label "Route", type "text", filterable yes',
      '  added rule when the logger is "payments": category billing',
      '  changed rule when the logger is "auth": category auth',
      "    position 1 -> 0",
      "Warning: 3 issues keep the field route; it shows as seen again when events name it.",
    ]);
  });

  it("says when nothing changes", () => {
    expect(
      planLines("web", {
        handle: null,
        version: 3,
        summary: "No change",
        effects: [],
        warnings: [],
        confirm: false,
      }),
    ).toEqual(["No change."]);
  });

  it("writes values as people read them", () => {
    expect([null, true, false, "a b", 7, ["x"]].map(show)).toEqual([
      "none",
      "yes",
      "no",
      '"a b"',
      "7",
      '["x"]',
    ]);
  });
});
