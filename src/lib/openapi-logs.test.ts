import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openApiDocument } from "./openapi";
import {
  logPaths,
  logSchemas,
  logTags,
  viewPaths,
  viewSchemas,
} from "./openapi-logs";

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
  parameters?: Array<{ name: string; in: string; required?: boolean }>;
};

describe("logs and saved views in the OpenAPI document", () => {
  it("are in it with the logs and apps routes, and in the served document", () => {
    const without = openApiDocument(true, false, false);
    const withLogs = openApiDocument(true, false, true);
    const noApps = openApiDocument(false, false, true);
    for (const path of Object.keys(logPaths())) {
      expect(without.paths, path).not.toHaveProperty([path]);
      expect(noApps.paths, path).not.toHaveProperty([path]);
      expect(withLogs.paths, path).toHaveProperty([path]);
    }
    for (const name of Object.keys(logSchemas)) {
      expect(without.components.schemas).not.toHaveProperty(name);
      expect(withLogs.components.schemas).toHaveProperty(name);
    }
    const tags = withLogs.tags.map((t) => t.name);
    for (const t of logTags) {
      expect(tags).toContain(t.name);
      expect(without.tags.map((x) => x.name)).not.toContain(t.name);
    }
    // The served document has them.
    expect("/logs" in openApiDocument().paths).toBe(true);
    // Saved views come with the apps routes: Issues and Explore have them.
    for (const path of Object.keys(viewPaths())) {
      expect(without.paths, path).toHaveProperty([path]);
      expect(noApps.paths, path).not.toHaveProperty([path]);
    }
    for (const name of Object.keys(viewSchemas))
      expect(without.components.schemas).toHaveProperty(name);
  });

  it("describe every method each route file exports, and no other", async () => {
    const paths = { ...logPaths(), ...viewPaths() } as Record<
      string,
      Record<string, Operation>
    >;
    const files = routes().filter((r) =>
      /^\/(logs|views)\b|^\/apps\/\[app\]\/log-alerts\b/.test(r),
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

  it("say views need a write key, searches can be too broad, and lines wait on the store", () => {
    const paths = { ...logPaths(), ...viewPaths() } as Record<
      string,
      Record<string, Operation>
    >;
    for (const [path, item] of Object.entries(paths))
      for (const [method, op] of Object.entries(item)) {
        const codes = Object.keys(op.responses);
        const at = `${method} ${path}`;
        expect(codes.includes("403"), at).toBe(method !== "get");
        expect(codes.includes("503"), at).toBe(path.startsWith("/logs"));
        expect(codes.includes("422"), at).toBe(
          path.startsWith("/logs") && path !== "/logs/{logId}",
        );
        expect(codes, at).toEqual(
          expect.arrayContaining(["401", "404", "429", "500"]),
        );
      }
    expect(
      paths["/logs/{logId}"].get.parameters?.find((p) => p.name === "app"),
    ).toMatchObject({ in: "query", required: true });
    expect(Object.keys(paths["/views/{viewId}"].delete.responses)).toEqual(
      expect.arrayContaining(["200", "204"]),
    );
  });

  it("describes the line as the CLI and the SDK docs read it", () => {
    const line = logSchemas.LogLine.properties as Record<string, unknown>;
    expect(Object.keys(line)).toEqual([
      "id",
      "appId",
      "appSlug",
      "time",
      "severity",
      "level",
      "levelLabel",
      "body",
      "service",
      "environment",
      "release",
      "source",
      "traceId",
      "spanId",
      "attributes",
      "pattern",
    ]);
    expect(
      Object.keys(logSchemas.LogTail.properties as Record<string, unknown>),
    ).toEqual(["logs", "after"]);
  });
});
