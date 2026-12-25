import { beforeEach, describe, expect, it } from "vitest";
import { user } from "@/db/schema";
import { createApp } from "./apps";
import { createProject } from "./projects";
import {
  allScope,
  areaPath,
  projectPath,
  projectScope,
  scopeOf,
  soleProjectPath,
} from "./scope";
import { ensureOwnTeam } from "./teams";
import { testDb } from "./test-db";

process.env.BETTER_AUTH_SECRET = "a-test-secret-long-enough-for-better-auth";

const T = Date.UTC(2026, 10, 14, 12);

let db: ReturnType<typeof testDb>["db"];
let shop: string;
let blog: string;

function made<T extends object>(r: T | { error: string }): T {
  if ("error" in r) throw new Error(r.error);
  return r;
}

beforeEach(() => {
  db = testDb().db;
  ensureOwnTeam(db, { id: "u1", name: "Owner" });
  db.insert(user)
    .values({ id: "u2", name: "Other", email: "other@example.com" })
    .run();
  ensureOwnTeam(db, { id: "u2", name: "Other" });
  shop = made(createProject(db, "u1", { name: "Shop" }, T)).project.id;
  blog = made(createProject(db, "u1", { name: "Blog" }, T)).project.id;
  for (const [name, projectId] of [
    ["API", shop],
    ["Web", shop],
    ["Posts", blog],
  ])
    made(createApp(db, "u1", { name, projectId }, T));
});

describe("scopes", () => {
  it("holds a project's apps, or the team's, and where its areas are", () => {
    const one = projectScope(db, "u1", shop)!;
    expect(one.apps.map((a) => a.name)).toEqual(["API", "Web"]);
    expect(one.base).toBe(projectPath(shop));
    expect(areaPath(one, "issues")).toBe(`/app/projects/${shop}/issues`);
    const all = allScope(db, "u1");
    expect(all.apps.map((a) => a.name)).toEqual(["API", "Posts", "Web"]);
    expect(areaPath(all, "logs")).toBe("/app/logs");
    expect(all.projects.map((p) => p.name)).toEqual(["Blog", "Shop"]);
  });

  it("has nothing for a project that is not the team's", () => {
    expect(projectScope(db, "u2", shop)).toBeNull();
    expect(scopeOf(db, "u2", shop)).toBeNull();
    expect(scopeOf(db, "u1", "no-such")).toBeNull();
    expect(scopeOf(db, "u2", undefined)!.apps).toEqual([]);
  });
});

describe("soleProjectPath", () => {
  it("has nothing with several projects, or inside one", () => {
    expect(soleProjectPath(allScope(db, "u1"), "issues", {})).toBeNull();
    expect(
      soleProjectPath(projectScope(db, "u1", shop)!, "issues", {}),
    ).toBeNull();
    // The other team has no project at all.
    expect(soleProjectPath(allScope(db, "u2"), "issues", {})).toBeNull();
  });

  it("opens a one-project team's lists inside its project, search kept", () => {
    const only = made(createProject(db, "u2", { name: "Only" }, T)).project.id;
    const all = allScope(db, "u2");
    expect(soleProjectPath(all, "issues", {})).toBe(
      `/app/projects/${only}/issues`,
    );
    expect(soleProjectPath(all, undefined)).toBe(`/app/projects/${only}`);
    // An empty env says "every environment" and is kept; a missing one is not.
    expect(
      soleProjectPath(all, "logs", {
        q: "level:error",
        env: "",
        range: undefined,
        apps: ["a1", "a2"],
      }),
    ).toBe(`/app/projects/${only}/logs?q=level%3Aerror&env=&apps=a1`);
  });
});
