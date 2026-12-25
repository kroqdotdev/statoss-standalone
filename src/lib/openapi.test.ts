import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appSchemas, openApiDocument, schemas } from "./openapi";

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
  parameters?: Array<{ name: string; in: string }>;
};

/** Walks every object in the document. */
function* walk(
  value: unknown,
  path = "$",
): Generator<[string, Record<string, unknown>]> {
  if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) yield* walk(v, `${path}[${i}]`);
  } else if (typeof value === "object" && value !== null) {
    yield [path, value as Record<string, unknown>];
    for (const [k, v] of Object.entries(value)) yield* walk(v, `${path}.${k}`);
  }
}

describe("openapi document", () => {
  const doc = openApiDocument();

  const FLAGS = [
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [true, true, false],
    [false, false, true],
    [true, true, true],
  ] as const;

  it.each(FLAGS)(
    "is 3.1: every reference resolves in the document and nothing uses the old nullable flag (apps %s, on-call %s, logs %s)",
    (withApps, withOnCall, withLogs) => {
      const d = openApiDocument(withApps, withOnCall, withLogs);
      expect(d.openapi).toBe("3.1.0");
      const components = d.components.schemas as Record<string, unknown>;
      for (const [path, node] of walk(d)) {
        if (typeof node.$ref === "string") {
          const name = node.$ref.split("/").pop() ?? "";
          expect(components[name], `${path} refers to ${name}`).toBeDefined();
        }
        expect(node.nullable, `${path} uses nullable`).toBeUndefined();
      }
    },
  );

  it.each(FLAGS)(
    "describes every route with an operationId, a summary and responses (apps %s, on-call %s, logs %s)",
    (withApps, withOnCall, withLogs) => {
      const d = openApiDocument(withApps, withOnCall, withLogs);
      const ids: string[] = [];
      for (const [path, item] of Object.entries(d.paths)) {
        for (const method of ["get", "post", "patch", "delete"] as const) {
          const op = (item as Record<string, unknown>)[method] as
            Record<string, unknown> | undefined;
          if (!op) continue;
          expect(op.operationId, `${method} ${path}`).toBeTruthy();
          expect(op.summary, `${method} ${path}`).toBeTruthy();
          expect(Object.keys(op.responses as object).length).toBeGreaterThan(0);
          expect(Array.isArray(op.tags) && op.tags.length).toBeTruthy();
          expect(
            d.tags.map((t) => t.name),
            `${method} ${path}`,
          ).toContain((op.tags as string[])[0]);
          ids.push(String(op.operationId));
        }
      }
      expect(new Set(ids).size).toBe(ids.length);
    },
  );

  it("names OAuth access tokens when connecting apps is on", () => {
    const text = (d: ReturnType<typeof openApiDocument>) =>
      JSON.stringify(d.components.securitySchemes) +
      JSON.stringify(d.paths["/me"]);
    const closed = openApiDocument(false, false, false, false);
    expect(closed.components.securitySchemes.bearer.description).toBe(
      "Authorization: Bearer sk_... with a key from Settings, API keys.",
    );
    expect(text(closed)).not.toMatch(/oauth/i);
    const open = openApiDocument(false, false, false, true);
    expect(open.components.securitySchemes.bearer.description).toContain(
      "/oauth/token",
    );
    expect(text(open)).toMatch(/oauth/i);
    // The served document has them.
    expect(/oauth/i.test(text(openApiDocument()))).toBe(true);
  });

  it("leaves the apps routes out when asked to", () => {
    const appPaths = (d: ReturnType<typeof openApiDocument>) =>
      Object.keys(d.paths).filter((p) => p.startsWith("/apps"));
    const without = openApiDocument(false, false);
    expect(appPaths(without)).toEqual([]);
    expect(without.tags.map((t) => t.name)).not.toContain("Apps");
    expect(Object.keys(without.components.schemas)).toEqual(
      Object.keys(schemas),
    );
    // The apps routes alone: on-call and logs add their own.
    const withApps = openApiDocument(true, false, false);
    expect(appPaths(withApps)).toEqual([
      "/apps",
      "/apps/{app}",
      "/apps/{app}/keys",
      "/apps/{app}/keys/{key}",
      "/apps/{app}/alert-rules",
      "/apps/{app}/alert-rules/{ruleId}",
      "/apps/{app}/schema",
      "/apps/{app}/schema/plan",
      "/apps/{app}/schema/apply",
      "/apps/{app}/schema/changes",
      "/apps/{app}/schema/changes/{changeId}/undo",
      "/apps/{app}/sourcemaps",
    ]);
    expect(withApps.tags.map((t) => t.name)).toContain("Apps");
    for (const name of Object.keys(appSchemas))
      expect(withApps.components.schemas).toHaveProperty(name);
    // The served document has them.
    expect(appPaths(openApiDocument()).length > 0).toBe(true);
  });

  it("documents projects whatever else is on, with projectId on pages and apps", () => {
    for (const d of [
      openApiDocument(false, false, false),
      openApiDocument(true, true, true),
    ]) {
      expect(
        Object.keys(d.paths).filter((p) => p.startsWith("/projects")),
      ).toEqual(["/projects", "/projects/{project}"]);
      expect(d.tags.map((t) => t.name)).toContain("Projects");
      expect(d.components.schemas).toHaveProperty("Project");
      const page = d.components.schemas.Page.properties as Record<
        string,
        unknown
      >;
      expect(page).toHaveProperty("projectId");
      const input = d.components.schemas.PageInput.properties as Record<
        string,
        unknown
      >;
      expect(input).toHaveProperty("projectId");
      expect(
        d.components.schemas.PagePatch.properties as Record<string, unknown>,
      ).toHaveProperty("projectId");
    }
    const withApps = openApiDocument(true, false, false);
    for (const name of ["App", "AppDetail"])
      expect(
        withApps.components.schemas[name].properties as Record<string, unknown>,
        name,
      ).toHaveProperty("projectId");
    const delete409 = (
      withApps.paths["/projects/{project}"] as unknown as {
        delete: { responses: Record<string, unknown> };
      }
    ).delete.responses;
    expect(delete409).toHaveProperty("409");
    const listApps = withApps.paths["/apps"] as unknown as {
      get: { parameters: Array<{ name: string; in: string }> };
    };
    expect(listApps.get.parameters).toContainEqual(
      expect.objectContaining({ name: "project", in: "query" }),
    );
  });

  it("keeps the dashboards with the apps, and who is on call with on-call", () => {
    const paths = (d: ReturnType<typeof openApiDocument>) =>
      Object.keys(d.paths).filter(
        (p) => p.startsWith("/dashboards") || p.endsWith("/on-call"),
      );
    const tags = (d: ReturnType<typeof openApiDocument>) =>
      d.tags.map((t) => t.name);
    const without = openApiDocument(false, false);
    expect(paths(without)).toEqual([]);
    expect(tags(without)).not.toContain("Dashboards");
    expect(tags(without)).not.toContain("On call");
    expect(paths(openApiDocument(true, false))).toEqual([
      "/dashboards",
      "/dashboards/{dashboardId}",
      "/dashboards/plan",
      "/dashboards/apply",
    ]);
    expect(tags(openApiDocument(true, false))).toEqual(
      expect.arrayContaining(["Apps", "Alert rules", "Dashboards"]),
    );
    const onCall = openApiDocument(false, true);
    expect(paths(onCall)).toEqual(["/pages/{pageId}/on-call"]);
    expect(tags(onCall)).toContain("On call");
    expect(onCall.components.schemas).toHaveProperty("OnCall");
    expect(Object.keys(onCall.paths).some((p) => p.startsWith("/apps"))).toBe(
      false,
    );
    // GET /apps and POST /apps share their path.
    expect(Object.keys(openApiDocument(true).paths["/apps"] ?? {})).toEqual(
      expect.arrayContaining(["get", "post"]),
    );
  });

  it("says a dashboard plan is refused to read keys and apply answers a 409", () => {
    const { paths } = openApiDocument(true);
    expect(paths["/dashboards/plan"]?.post.responses).toHaveProperty("403");
    expect(paths["/dashboards/apply"]?.post.responses).toHaveProperty("409");
    for (const path of [
      "/apps/{app}",
      "/apps/{app}/keys/{key}",
      "/apps/{app}/alert-rules/{ruleId}",
    ])
      expect(
        (paths[path as keyof typeof paths] as { delete?: unknown })?.delete,
        path,
      ).toBeTruthy();
  });

  it("says apply and undo answer a 409 when something changed since", () => {
    const { paths } = openApiDocument(true);
    expect(paths["/apps/{app}/schema/apply"]?.post.responses).toHaveProperty(
      "409",
    );
    expect(
      paths["/apps/{app}/schema/changes/{changeId}/undo"]?.post.responses,
    ).toHaveProperty("409");
    expect(paths["/apps/{app}/schema/plan"]?.post.responses).toHaveProperty(
      "403",
    );
  });

  it("spells optional fields as a type list or a oneOf with null", () => {
    const page = schemas.Page.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(page.customDomain.type).toEqual(["string", "null"]);
    const monitor = schemas.Monitor.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(monitor.heartbeat.type).toEqual(["object", "null"]);
  });

  it("types whole numbers as integers and header values as strings", () => {
    const input = schemas.MonitorInput.properties as Record<
      string,
      Record<string, unknown>
    >;
    for (const field of [
      "port",
      "warnDays",
      "periodMinutes",
      "graceMinutes",
      "slowThresholdMs",
      "expectStatus",
    ])
      expect(input[field].type, field).toBe("integer");
    expect(input.headers.additionalProperties).toEqual({ type: "string" });
    expect(input.dnsExpect.maxLength).toBe(500);
    expect(input.vendorComponent.maxLength).toBe(200);
  });

  it("says a 429 carries Retry-After", () => {
    const op = doc.paths["/pages"]?.get as {
      responses: Record<string, { headers?: Record<string, unknown> }>;
    };
    expect(op.responses["429"].headers).toHaveProperty("Retry-After");
  });

  it("describes every method each route file under /api/v1 exports, and no other, but for the MCP, the document itself and the JSON 404 for the rest", async () => {
    // Everything switched on: the document with all its parts.
    const paths = openApiDocument(true, true, true).paths as Record<
      string,
      Record<string, unknown>
    >;
    const files = routes().filter(
      (r) =>
        r !== "/openapi.json" &&
        r !== "/[[...path]]" &&
        !/^\/mcp(\/|$)/.test(r),
    );
    expect(files.map(asPath).sort()).toEqual(Object.keys(paths).sort());
    for (const route of files) {
      const mod = (await import(
        /* @vite-ignore */ `../app/api/v1${route}/route`
      )) as object;
      const methods = ["GET", "POST", "PATCH", "PUT", "DELETE"]
        .filter((m) => m in mod)
        .map((m) => m.toLowerCase());
      const item = paths[asPath(route)];
      const documented = Object.keys(item).filter((k) => k !== "parameters");
      expect(documented.sort(), route).toEqual(methods.sort());
      // Each path parameter is declared, on the path or on the method.
      const named = [...asPath(route).matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      for (const method of documented) {
        const op = item[method] as Operation;
        const declared = [
          ...((item.parameters as Operation["parameters"]) ?? []),
          ...(op.parameters ?? []),
        ]
          .filter((p) => p.in === "path")
          .map((p) => p.name);
        expect(declared.sort(), `${method} ${route}`).toEqual(named.sort());
      }
    }
  });

  it("describes the page's alerts with the on-call routes, and the plan's handle as nullable", () => {
    const without = openApiDocument(true, false, false);
    const withOnCall = openApiDocument(false, true, false);
    for (const path of [
      "/pages/{pageId}/alerts",
      "/pages/{pageId}/alerts/{alertId}",
      "/pages/{pageId}/alerts/{alertId}/{action}",
    ]) {
      expect(without.paths, path).not.toHaveProperty([path]);
      expect(withOnCall.paths, path).toHaveProperty([path]);
    }
    expect(withOnCall.components.schemas).toHaveProperty("Alert");
    expect(without.components.schemas).not.toHaveProperty("Alert");
    const plan = openApiDocument(true).components.schemas as Record<
      string,
      { properties: Record<string, { type?: unknown }> }
    >;
    expect(plan.SchemaPlan.properties.handle.type).toEqual(["string", "null"]);
    expect(plan.SchemaPlan.properties.expiresAt.type).toEqual([
      "string",
      "null",
    ]);
    expect(plan.SchemaPlan.properties).toHaveProperty("changes");
    const code = (
      schemas.Error.properties as Record<
        string,
        { properties: { code: { description: string } } }
      >
    ).error.properties.code.description;
    expect(code).toContain("suspended");
    expect(code).toContain("out_of_reach");
  });

  it("documents the confirm query on a view's removal, a widget's data, and the history's 400", () => {
    const d = openApiDocument(true, false, false);
    const remove = (
      d.paths["/views/{viewId}"] as unknown as {
        delete: { parameters: Array<{ name: string; in: string }> };
      }
    ).delete;
    expect(remove.parameters).toContainEqual(
      expect.objectContaining({ name: "confirm", in: "query" }),
    );
    const widget = d.components.schemas.Widget as {
      properties: Record<string, unknown>;
    };
    expect(widget.properties).toHaveProperty("data");
    expect(widget.properties).toHaveProperty("dataError");
    const changes = d.paths["/apps/{app}/schema/changes"] as unknown as {
      get: { responses: Record<string, unknown> };
    };
    expect(changes.get.responses).toHaveProperty("400");
  });
});
