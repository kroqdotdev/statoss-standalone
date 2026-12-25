import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { app, issueAlertRule, logAlertRule, statusPage } from "@/db/schema";
import { createApp } from "./apps";
import { createRule, defaultRuleInput } from "./issue-alerts";
import { createLogRule, defaultLogRuleInput } from "./log-alerts";
import { pageAlertRuleCount } from "./page-rules";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };

const T = Date.UTC(2026, 9, 9, 12);

let db: ReturnType<typeof testDb>["db"];

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("alert rules that go with a page", () => {
  it("counts the issue and log rules that send to it, and only those", () => {
    db.insert(statusPage)
      .values({ id: "p2", userId: "u1", name: "Second", slug: "second" })
      .run();
    const made = createApp(db, "u1", { name: "Web", pageId: "p1" }, T);
    if ("error" in made) throw new Error(made.error);
    const web = db.select().from(app).where(eq(app.id, made.app.id)).get()!;
    expect(pageAlertRuleCount(db, "p1")).toBe(0);

    for (const [pageId, name] of [
      ["p1", "One"],
      ["p1", "Two"],
      ["p2", "Elsewhere"],
    ] as const) {
      const rule = createRule(
        db,
        web,
        { ...defaultRuleInput(pageId), name },
        T,
      );
      if ("error" in rule) throw new Error(rule.error);
    }
    const log = createLogRule(
      db,
      web,
      { ...defaultLogRuleInput("p1", "level:error"), name: "Errors" },
      T,
    );
    if ("error" in log) throw new Error(log.error);

    expect(pageAlertRuleCount(db, "p1")).toBe(3);
    expect(pageAlertRuleCount(db, "p2")).toBe(1);
    expect(pageAlertRuleCount(db, "nope")).toBe(0);

    // What the count says is what deleting the page takes with it.
    db.delete(statusPage).where(eq(statusPage.id, "p1")).run();
    expect(db.select().from(issueAlertRule).all()).toHaveLength(1);
    expect(db.select().from(logAlertRule).all()).toHaveLength(0);
  });
});
