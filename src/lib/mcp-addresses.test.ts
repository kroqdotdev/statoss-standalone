import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/db";
import { app, appNum } from "@/db/schema";
import { createApiKey } from "./api-keys";
import { keyedMcp, type McpAddress } from "./mcp-addresses";
import { testDb } from "./test-db";

/*
 * The keyed MCP addresses: everything the key
 * may do, only the tools that read, and one app's tools with the app taken
 * as given. Both protocol eras at each.
 */

const globals = globalThis as { __statossDb?: ReturnType<typeof openDb> };
let secret = "";

beforeEach(() => {
  const handle = testDb();
  globals.__statossDb = handle;
  handle.db
    .insert(app)
    .values({
      id: "ap1",
      teamId: "u1",
      num: 1,
      name: "Web",
      slug: "web",
      pageId: "p1",
      createdAt: Date.now(),
    })
    .run();
  handle.db.insert(appNum).values({ num: 1, appId: "ap1" }).run();
  const made = createApiKey(
    handle.db,
    { userId: "u1", name: "agent", access: "write", pageId: null },
    Date.now(),
  );
  if ("error" in made) throw new Error(made.error);
  secret = made.secret;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

function modern(method: string, params: Record<string, unknown> = {}) {
  return new Request("https://statoss.test/api/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: META },
    }),
  });
}

function legacy(method: string, params: Record<string, unknown> = {}) {
  return new Request("https://statoss.test/api/v1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

interface Listed {
  name: string;
  inputSchema: { properties: Record<string, unknown>; required: string[] };
  annotations: { readOnlyHint: boolean };
}

async function list(address: McpAddress, request = modern("tools/list")) {
  const res = await keyedMcp(request, address);
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: { tools: Listed[] } }).result.tools;
}

/** The `result` of a tool call's answer; fails the test on a JSON-RPC error. */
async function resultOf(res: Response) {
  const body = (await res.json()) as {
    result?: { isError?: boolean; content: Array<{ text: string }> };
    error?: { message: string };
  };
  expect(body.error, body.error?.message).toBeUndefined();
  return body.result!;
}

describe("the keyed MCP addresses", () => {
  it("lists everything at /api/v1/mcp, in the same order each time", async () => {
    const tools = await list({ kind: "all" });
    const names = tools.map((t) => t.name);
    expect(names).toContain("create_monitor");
    expect(names).toContain("get_app_schema");
    expect((await list({ kind: "all" })).map((t) => t.name)).toEqual(names);
  });

  it("lists and answers only the tools that read at /read, even for a write key", async () => {
    const all = await list({ kind: "all" });
    const read = await list({ kind: "read" });
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((t) => t.annotations.readOnlyHint)).toBe(true);
    expect(read.map((t) => t.name)).toEqual(
      all.filter((t) => t.annotations.readOnlyHint).map((t) => t.name),
    );
    const res = await keyedMcp(
      modern("tools/call", {
        name: "create_monitor",
        arguments: { pageId: "p1", type: "http", url: "https://example.org" },
      }),
      { kind: "read" },
    );
    // Not listed, but a call is answered with why, not as an unknown tool.
    expect(await resultOf(res)).toMatchObject({
      isError: true,
      content: [{ text: "This address can only read." }],
    });
    // The older protocol, the same list.
    const old = await list({ kind: "read" }, legacy("tools/list"));
    expect(old.map((t) => t.name)).toEqual(read.map((t) => t.name));
  });

  it("answers a read key's call to a write tool with why, though it lists none", async () => {
    const made = createApiKey(
      globals.__statossDb!.db,
      { userId: "u1", name: "reader", access: "read", pageId: null },
      Date.now(),
    );
    if ("error" in made) throw new Error(made.error);
    secret = made.secret;
    const names = (await list({ kind: "all" })).map((t) => t.name);
    expect(names).toContain("list_pages");
    for (const tool of ["create_monitor", "list_app_keys", "update_issue"])
      expect(names).not.toContain(tool);
    const refused = {
      isError: true,
      content: [{ text: "This key can only read." }],
    };
    for (const [address, name, args] of [
      [
        { kind: "all" },
        "create_monitor",
        { pageId: "p1", type: "http", url: "https://example.org" },
      ],
      [{ kind: "all" }, "list_app_keys", { appId: "web" }],
      [{ kind: "read" }, "create_monitor", { pageId: "p1" }],
      [{ kind: "app", ref: "web" }, "list_app_keys", {}],
      [{ kind: "app", ref: "web" }, "update_issue", { issueId: "x" }],
    ] as Array<[McpAddress, string, Record<string, unknown>]>) {
      expect(
        await resultOf(
          await keyedMcp(
            modern("tools/call", { name, arguments: args }),
            address,
          ),
        ),
        name,
      ).toMatchObject(refused);
      const old = await keyedMcp(
        legacy("tools/call", { name, arguments: args }),
        address,
      );
      expect(await resultOf(old), name).toMatchObject(refused);
    }
    // A tool nobody has is still unknown.
    const nobody = await keyedMcp(
      modern("tools/call", { name: "no_such_tool", arguments: {} }),
      { kind: "all" },
    );
    expect(
      ((await nobody.json()) as { error: { code: number } }).error.code,
    ).toBe(-32602);
  });

  it("lists one app's tools with the app taken as given, by id or slug", async () => {
    for (const ref of ["ap1", "web"]) {
      const tools = await list({ kind: "app", ref });
      expect(tools.map((t) => t.name)).toEqual([
        "get_app_schema",
        "list_schema_changes",
        "plan_schema_change",
        "apply_schema_change",
        "undo_schema_change",
        "list_issues",
        "get_issue",
        "list_issue_events",
        "update_issue",
        "update_issues",
        "comment_on_issue",
        "merge_issues",
        "search_events",
        "get_event",
        "list_releases",
        "get_release",
        "list_sourcemaps",
        "search_logs",
        "tail_logs",
        "get_log",
        "log_volume",
        "log_facets",
        "log_patterns",
        "list_log_alerts",
        "get_log_alert",
        "create_log_alert",
        "update_log_alert",
        "remove_log_alert",
        "get_app",
        "update_app",
        "remove_app",
        "list_app_keys",
        "add_app_key",
        "update_app_key",
        "revoke_app_key",
        "list_alert_rules",
        "get_alert_rule",
        "create_alert_rule",
        "update_alert_rule",
        "remove_alert_rule",
      ]);
      for (const t of tools) {
        expect(t.inputSchema.properties).not.toHaveProperty("appId");
        expect(t.inputSchema.required).not.toContain("appId");
      }
    }
    const res = await keyedMcp(
      modern("tools/call", { name: "get_app_schema", arguments: {} }),
      { kind: "app", ref: "web" },
    );
    const body = (await res.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(body.result.isError).toBeUndefined();
    expect(body.result.content[0].text).toContain("version");
    // Initialize names the app.
    const init = (await (
      await keyedMcp(legacy("initialize", { protocolVersion: "2025-06-18" }), {
        kind: "app",
        ref: "web",
      })
    ).json()) as { result: { instructions: string } };
    expect(init.result.instructions).toContain("Web (web)");
  });

  it("lets update_issue take null to clear the assignee", async () => {
    const tools = await list({ kind: "app", ref: "web" });
    const schema = tools.find((t) => t.name === "update_issue")?.inputSchema;
    expect(schema?.properties.assignee).toMatchObject({
      type: ["string", "null"],
    });
  });

  it("answers an app it does not know with a 404", async () => {
    const res = await keyedMcp(modern("tools/list"), {
      kind: "app",
      ref: "nope",
    });
    expect(res.status).toBe(404);
  });

  it("marks its lists private: they depend on the credential", async () => {
    const res = await keyedMcp(modern("tools/list"), { kind: "read" });
    const body = (await res.json()) as {
      result: { cacheScope: string; ttlMs: number; resultType: string };
    };
    expect(body.result).toMatchObject({
      cacheScope: "private",
      resultType: "complete",
    });
    expect(body.result.ttlMs).toBeGreaterThan(0);
  });
});
