import { describe, expect, it } from "vitest";
import {
  createTemplate,
  deleteTemplate,
  templateViews,
  updateTemplate,
} from "./templates";
import { testDb } from "./test-db";

describe("incident templates", () => {
  it("creates, lists, edits and deletes a template with its monitors", () => {
    const { db } = testDb();
    const id = createTemplate(
      db,
      "p1",
      {
        name: "API errors",
        kind: "incident",
        title: "Elevated API error rate",
        status: "identified",
        impact: "partial",
        body: "We are on it.",
        monitorIds: ["m1"],
      },
      1000,
    );
    expect(templateViews(db, "p1")).toEqual([
      {
        id,
        name: "API errors",
        kind: "incident",
        title: "Elevated API error rate",
        status: "identified",
        impact: "partial",
        body: "We are on it.",
        monitorIds: ["m1"],
      },
    ]);
    updateTemplate(db, "p1", id, {
      name: "Upgrade",
      kind: "maintenance",
      title: "Database upgrade",
      status: null,
      impact: "none",
      body: "",
      monitorIds: [],
    });
    expect(templateViews(db, "p1")[0]).toMatchObject({
      kind: "maintenance",
      monitorIds: [],
    });
    // Another page cannot touch it.
    deleteTemplate(db, "p2", id);
    expect(templateViews(db, "p1")).toHaveLength(1);
    deleteTemplate(db, "p1", id);
    expect(templateViews(db, "p1")).toHaveLength(0);
  });
});
