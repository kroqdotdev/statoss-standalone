import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openApiDocument } from "./openapi";
import { issuePaths, issueSchemas, issueTags } from "./openapi-issues";

const API = join(__dirname, "../app/api/v1");

/** Route folders under src/app/api/v1, as OpenAPI paths. */
function routes(dir = API, base = ""): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory())
      found.push(...routes(path, `${base}/${name}`));
    else if (name === "route.ts") found.push(base);
  }
  return found;
}

const asPath = (route: string) =>
  route.replace(/\[([^\]]+)\]/g, (_, name: string) => `{${name}}`);

type Operation = {
  tags: string[];
  responses: Record<string, unknown>;
  parameters?: Array<{ name: string; in: string }>;
};

describe("the issues, events, releases and source maps in the OpenAPI document", () => {
  it("are in it only once errors open to every team", () => {
    const without = openApiDocument(false);
    const withIssues = openApiDocument(true);
    for (const path of Object.keys(issuePaths())) {
      expect(without.paths, path).not.toHaveProperty([path]);
      expect(withIssues.paths, path).toHaveProperty([path]);
    }
    for (const name of Object.keys(issueSchemas)) {
      expect(without.components.schemas).not.toHaveProperty(name);
      expect(withIssues.components.schemas).toHaveProperty(name);
    }
    const tags = withIssues.tags.map((t) => t.name);
    for (const t of issueTags) {
      expect(tags).toContain(t.name);
      expect(without.tags.map((x) => x.name)).not.toContain(t.name);
    }
  });

  it("describe every method each route file exports, and no other", async () => {
    const paths = issuePaths() as Record<string, Record<string, Operation>>;
    const files = routes().filter((r) =>
      /^\/(issues|events|releases)\b|^\/apps\/\[app\]\/sourcemaps$/.test(r),
    );
    expect(files.map(asPath).sort()).toEqual(Object.keys(paths).sort());
    for (const route of files) {
      const mod = (await import(
        /* @vite-ignore */ `../app/api/v1${route}/route`
      )) as object;
      const methods = ["GET", "POST", "PATCH", "PUT", "DELETE"].filter(
        (m) => m in mod,
      );
      expect(Object.keys(paths[asPath(route)]).sort(), route).toEqual(
        methods.map((m) => m.toLowerCase()).sort(),
      );
      // Each path parameter is declared.
      for (const [method, op] of Object.entries(paths[asPath(route)])) {
        const named = [...asPath(route).matchAll(/\{(\w+)\}/g)].map(
          (m) => m[1],
        );
        expect(
          (op.parameters ?? [])
            .filter((p) => p.in === "path")
            .map((p) => p.name),
          `${method} ${route}`,
        ).toEqual(named);
      }
    }
  });

  it("say a change needs a write key, and that reading events can wait on the store", () => {
    const paths = issuePaths() as Record<string, Record<string, Operation>>;
    const fromStore = [
      "/issues/{issueId}/events",
      "/events",
      "/events/{eventId}",
    ];
    for (const [path, item] of Object.entries(paths))
      for (const [method, op] of Object.entries(item)) {
        const codes = Object.keys(op.responses);
        expect(codes.includes("403"), `${method} ${path}`).toBe(
          method !== "get",
        );
        expect(codes.includes("503"), `${method} ${path}`).toBe(
          fromStore.includes(path),
        );
        expect(codes, `${method} ${path}`).toEqual(
          expect.arrayContaining(["401", "404", "429", "500"]),
        );
      }
  });
});
