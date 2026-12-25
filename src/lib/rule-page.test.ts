import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app, statusPage, type App } from "@/db/schema";
import type { Caller } from "./api";
import { defaultRulePage, ruleReaches } from "./api-apps";
import { createApp } from "./apps";
import { createRule, defaultRuleInput } from "./issue-alerts";
import { onCallPageOf, projectOnCallPage } from "./on-call-page";
import { createStatusPage } from "./page-ops";
import { serverLimits } from "./server-limits";
import {
  PROJECT_ON_CALL,
  rulePageAllowed,
  rulePageChoices,
  rulePageStart,
} from "./rule-page";
import { ruleFormProps } from "./rule-views";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const T = Date.UTC(2026, 10, 14, 12);

const globals = globalThis as { __statossDb?: ReturnType<typeof testDb> };
let db: ReturnType<typeof testDb>["db"];
/** An app in a project of its own, which has no status page. */
let worker: App;

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  db = handle.db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  const made = createApp(db, "u1", { name: "Worker" }, T);
  if ("error" in made) throw new Error(made.error);
  worker = made.app;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const onCallPages = () =>
  db.select().from(statusPage).where(eq(statusPage.internal, true)).all();

describe("where a rule of an app in a project with no status page goes", () => {
  it("offers the team's status pages, then the project's on-call, and starts there", () => {
    const choices = rulePageChoices(db, worker);
    expect(choices).toEqual([
      { id: "p1", name: "Example", alertsOn: true, internal: false },
      {
        id: PROJECT_ON_CALL,
        name: "On-call for Worker",
        alertsOn: true,
        internal: true,
      },
    ]);
    expect(rulePageStart(db, worker, choices)).toBe(PROJECT_ON_CALL);
    // Reading the form makes nothing.
    expect(ruleFormProps(db, "u1", worker, null).values.pageId).toBe(
      PROJECT_ON_CALL,
    );
    expect(onCallPages()).toEqual([]);
  });

  it("makes the on-call page when the first rule is saved, and only then", () => {
    // A refused rule makes no page.
    const refused = createRule(
      db,
      worker,
      { ...defaultRuleInput(PROJECT_ON_CALL), name: "" },
      T,
    );
    expect(refused).toEqual({ error: "Give the rule a name." });
    expect(onCallPages()).toEqual([]);
    const made = createRule(
      db,
      worker,
      { ...defaultRuleInput(PROJECT_ON_CALL), name: "Crashes" },
      T,
    );
    if ("error" in made) throw new Error(made.error);
    const page = projectOnCallPage(db, worker.projectId!)!;
    expect(made.view.page).toEqual({
      id: page.id,
      name: "On-call for Worker",
      internal: true,
      projectId: worker.projectId,
      projectName: "Worker",
    });
    // The next rule offers and starts on the page that is there now.
    const choices = rulePageChoices(db, worker);
    expect(choices.at(-1)).toMatchObject({
      id: page.id,
      name: "On-call for Worker",
      internal: true,
    });
    expect(rulePageStart(db, worker, choices)).toBe(page.id);
  });

  it("offers the project's status page, and no on-call, once it has one", () => {
    const shop = createStatusPage(
      db,
      "u1",
      serverLimits(),
      { name: "Shop", slug: "shop", projectId: worker.projectId! },
      T,
    );
    if ("error" in shop) throw new Error(shop.error);
    const choices = rulePageChoices(db, worker);
    expect(choices.map((c) => c.id)).toEqual(["p1", shop.page.id]);
    expect(rulePageStart(db, worker, choices)).toBe(shop.page.id);
  });

  it("keeps an app in no project to the team's status pages", () => {
    const loose = { ...worker, projectId: null };
    db.update(app).set({ projectId: null }).where(eq(app.id, worker.id)).run();
    expect(rulePageChoices(db, loose).map((c) => c.id)).toEqual(["p1"]);
    expect(rulePageAllowed(db, loose, PROJECT_ON_CALL)).toBe(false);
  });

  it("refuses another project's on-call page, unless the rule is on it already", () => {
    const other = createApp(db, "u1", { name: "Other" }, T);
    if ("error" in other) throw new Error(other.error);
    const theirs = onCallPageOf(db, "u1", other.app.projectId!)!;
    expect(rulePageAllowed(db, worker, theirs.id)).toBe(false);
    expect(rulePageAllowed(db, worker, theirs.id, theirs.id)).toBe(true);
    expect(rulePageAllowed(db, worker, "p1")).toBe(true);
  });
});

describe("the API's page for a rule", () => {
  const caller = (over: Partial<Caller> = {}): Caller =>
    ({
      userId: "u1",
      key: { pageId: null },
      ...over,
    }) as Caller;

  it("defaults to the app's page, the key's, then the project's on-call", () => {
    expect(defaultRulePage(caller(), worker)).toBe(PROJECT_ON_CALL);
    expect(
      defaultRulePage(
        caller({ key: { pageId: "p1" } } as Partial<Caller>),
        worker,
      ),
    ).toBe("p1");
    expect(defaultRulePage(caller(), { ...worker, pageId: "p1" })).toBe("p1");
    expect(defaultRulePage(caller(), { ...worker, projectId: null })).toBe(
      null,
    );
  });

  it("lets a key held to a page reach only it, and an app's token its project's on-call", () => {
    const held = caller({ key: { pageId: "p1" } } as Partial<Caller>);
    expect(ruleReaches(held, worker, PROJECT_ON_CALL)).toBe(false);
    expect(ruleReaches(caller(), worker, PROJECT_ON_CALL)).toBe(true);
    const page = onCallPageOf(db, "u1", worker.projectId!)!;
    const token = caller({
      oauth: { appId: worker.id },
    } as Partial<Caller>);
    expect(ruleReaches(token, worker, page.id)).toBe(true);
    expect(ruleReaches(token, worker, "p1")).toBe(false);
  });

  it("does not let an app's token reach a status page of its project through the project's on-call", () => {
    // The project gets a status page and no on-call page: its on-call is
    // that status page, which is not the app's.
    db.insert(statusPage)
      .values({
        id: "shop",
        userId: "u1",
        name: "Shop",
        slug: "shop",
        projectId: worker.projectId,
      })
      .run();
    const token = caller({
      oauth: { appId: worker.id },
    } as Partial<Caller>);
    expect(ruleReaches(token, worker, PROJECT_ON_CALL)).toBe(false);
    expect(ruleReaches(caller(), worker, PROJECT_ON_CALL)).toBe(true);
  });
});
