import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { app, type App } from "@/db/schema";
import { applyChanges, readChanges } from "./app-schema";
import { createApp } from "./apps";
import { createRule, defaultRuleInput } from "./issue-alerts";
import { ruleFormProps, rulePrefill } from "./rule-views";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const T = Date.UTC(2026, 9, 8, 12);
let db: ReturnType<typeof testDb>["db"];
let web: App;

beforeEach(() => {
  db = testDb().db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, T);
  if ("error" in made) throw new Error(made.error);
  applyChanges(
    db,
    made.app,
    readChanges([
      { op: "set", kind: "level", key: "card-declined", like: "warning" },
      { op: "set", kind: "level", key: "lost-sale", like: "fatal" },
      { op: "set", kind: "category", key: "billing", label: "Billing" },
      { op: "set", kind: "category", key: "biling" },
      { op: "merge", kind: "category", key: "biling", into: "billing" },
      { op: "set", kind: "category", key: "secret", hidden: true },
      { op: "set", kind: "field", key: "route", label: "Route" },
    ]),
    { id: "u1", label: "owner@example.com", via: "dashboard" },
    T,
  );
  web = db.select().from(app).where(eq(app.id, made.app.id)).get()!;
});

describe("rulePrefill", () => {
  it("reads Explore's search through the app's schema", () => {
    expect(
      rulePrefill(db, web, {
        environment: "production",
        tag: ["Route=/checkout", "browser=Firefox", "no-value"],
        level: "card-declined",
        category: ["Billing", "biling", "ops"],
      }),
    ).toEqual({
      environments: ["production"],
      tags: [
        ["route", "/checkout"],
        ["browser", "Firefox"],
      ],
      // A level of the app's own takes its range's built-in level.
      minLevel: "warning",
      // A label and a merged spelling read as the category they name.
      categories: ["billing", "ops"],
    });
  });

  it("takes the lowest range of several levels, and any below info", () => {
    const level = (l: string | string[]) =>
      rulePrefill(db, web, { level: l })?.minLevel;
    expect(level(["lost-sale", "card-declined"])).toBe("warning");
    expect(level("lost-sale")).toBe("fatal");
    expect(level("error")).toBe("error");
    expect(level("debug")).toBe("");
    expect(rulePrefill(db, web, {})).toBeNull();
  });

  it("keeps within a rule's limits", () => {
    const p = rulePrefill(db, web, {
      tag: Array.from({ length: 8 }, (_, i) => `t${i}=v`),
      category: Array.from({ length: 25 }, (_, i) => `c${i}`),
      environment: "e".repeat(100),
    })!;
    expect(p.tags).toHaveLength(5);
    expect(p.categories).toHaveLength(20);
    expect(p.environments[0]).toHaveLength(64);
  });
});

describe("ruleFormProps", () => {
  it("fills a new rule from the search and offers the app's categories", () => {
    const form = ruleFormProps(
      db,
      "u1",
      web,
      null,
      rulePrefill(db, web, {
        environment: "production",
        tag: "route=/checkout",
        level: "card-declined",
        category: "Billing",
      }),
    );
    expect(form.values).toMatchObject({
      environments: "production",
      tags: "route=/checkout",
      minLevel: "warning",
      categories: ["billing"],
    });
    // Neither the merged spelling nor the hidden category is offered.
    expect(form.categories).toEqual([{ key: "billing", label: "Billing" }]);
  });

  it("shows a rule's own categories, those the app no longer shows too", () => {
    const made = createRule(
      db,
      web,
      { ...defaultRuleInput("p1"), name: "Billing", categories: ["secret"] },
      T,
    );
    if ("error" in made) throw new Error(made.error);
    const form = ruleFormProps(db, "u1", web, made.view);
    expect(form.values.categories).toEqual(["secret"]);
    expect(form.categories).toEqual([
      { key: "billing", label: "Billing" },
      { key: "secret", label: "secret" },
    ]);
  });
});
