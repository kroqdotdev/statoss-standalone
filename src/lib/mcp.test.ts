import { describe, expect, it } from "vitest";
import {
  appTools,
  handleMcp,
  mcpHeaderValue,
  objectSchema,
  type McpTool,
} from "./mcp";

const tools: McpTool[] = [
  {
    name: "echo",
    aliases: ["repeat"],
    description: "Says it back.",
    inputSchema: objectSchema(
      { text: { type: "string", description: "What to say." } },
      ["text"],
    ),
    run: (args) => ({ said: args.text }),
  },
  {
    name: "fail",
    description: "Always fails.",
    inputSchema: objectSchema({}),
    run: () => {
      throw new Error("no");
    },
  },
  {
    name: "refuse",
    description: "Refuses on purpose.",
    inputSchema: objectSchema({}),
    run: () => {
      throw Object.assign(new Error("Not for you."), {
        status: 403,
        code: "read_only",
      });
    },
  },
];

const server = { name: "test", version: "1" };

function post(body: unknown): Request {
  return new Request("https://example.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("mcp", () => {
  it("initializes, lists tools and calls one", async () => {
    const init = await (
      await handleMcp(
        post({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        }),
        tools,
        server,
      )
    ).json();
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.serverInfo).toEqual(server);
    const list = await (
      await handleMcp(
        post({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        tools,
        server,
      )
    ).json();
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "echo",
      "fail",
      "refuse",
    ]);
    const call = await (
      await handleMcp(
        post({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "echo", arguments: { text: "hi" } },
        }),
        tools,
        server,
      )
    ).json();
    expect(JSON.parse(call.result.content[0].text)).toEqual({ said: "hi" });
    // A former name still answers, though tools/list never shows it.
    const aliased = await (
      await handleMcp(
        post({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "repeat", arguments: { text: "again" } },
        }),
        tools,
        server,
      )
    ).json();
    expect(JSON.parse(aliased.result.content[0].text)).toEqual({
      said: "again",
    });
  });

  it("reports a tool that throws as an error result, and an unknown tool as an error", async () => {
    const failed = await (
      await handleMcp(
        post({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "fail" },
        }),
        tools,
        server,
      )
    ).json();
    expect(failed.result.isError).toBe(true);
    // A bug's message stays on the server; a refusal's message goes out.
    expect(failed.result.content[0].text).toBe(
      "Something went wrong on the server.",
    );
    const refused = await (
      await handleMcp(
        post({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "refuse" },
        }),
        tools,
        server,
      )
    ).json();
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toBe("Not for you.");
    const unknown = await (
      await handleMcp(
        post({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "nope" },
        }),
        tools,
        server,
      )
    ).json();
    expect(unknown.error.code).toBe(-32602);
  });

  it("answers notifications with 202 and refuses GET", async () => {
    const res = await handleMcp(
      post({ jsonrpc: "2.0", method: "notifications/initialized" }),
      tools,
      server,
    );
    expect(res.status).toBe(202);
    const get = await handleMcp(
      new Request("https://example.test/mcp"),
      tools,
      server,
    );
    expect(get.status).toBe(405);
    const bad = await handleMcp(
      new Request("https://example.test/mcp", { method: "POST", body: "{" }),
      tools,
      server,
    );
    expect(bad.status).toBe(400);
  });

  it("lists every tool with annotations: read-only unless it writes, destructive only when it says so", async () => {
    const more: McpTool[] = [
      ...tools,
      {
        name: "add",
        write: true,
        description: "Adds something.",
        inputSchema: objectSchema({}),
        run: () => null,
      },
      {
        name: "drop",
        write: true,
        annotations: { destructiveHint: true, title: "Drop" },
        description: "Drops something.",
        inputSchema: objectSchema({}),
        run: () => null,
      },
    ];
    const list = await (
      await handleMcp(
        post({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        more,
        server,
      )
    ).json();
    const hints = Object.fromEntries(
      list.result.tools.map((t: { name: string; annotations: unknown }) => [
        t.name,
        t.annotations,
      ]),
    );
    expect(hints).toEqual({
      echo: { readOnlyHint: true, openWorldHint: false },
      fail: { readOnlyHint: true, openWorldHint: false },
      refuse: { readOnlyHint: true, openWorldHint: false },
      add: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      drop: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
        title: "Drop",
      },
    });
  });

  it("handles a batch", async () => {
    const res = await handleMcp(
      post([
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", id: 2, method: "nothing" },
      ]),
      tools,
      server,
    );
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body[0].result).toEqual({});
    expect(body[1].error.code).toBe(-32601);
  });
});

/** A 2026-07-28 request: the version and capabilities in _meta, the headers to match. */
function modern(
  method: string,
  params: Record<string, unknown> = {},
  options: {
    headers?: Record<string, string | null>;
    meta?: Record<string, unknown>;
  } = {},
): Request {
  const meta = options.meta ?? {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
  };
  const headers: Record<string, string | null> = {
    "content-type": "application/json",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    ...options.headers,
  };
  return new Request("https://example.test/mcp", {
    method: "POST",
    headers: Object.fromEntries(
      Object.entries(headers).filter(
        (e): e is [string, string] => e[1] !== null,
      ),
    ),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { ...params, _meta: meta },
    }),
  });
}

describe("mcp 2026-07-28", () => {
  const named = { ...server, instructions: "Use echo." };

  it("answers without initialize: tools/list with resultType, caching and serverInfo", async () => {
    const res = await handleMcp(modern("tools/list"), tools, named);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result).toMatchObject({
      resultType: "complete",
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": server },
    });
    expect(body.result.ttlMs).toBeGreaterThan(0);
    expect(body.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "echo",
      "fail",
      "refuse",
    ]);
    const publicList = await (
      await handleMcp(modern("tools/list"), tools, named, undefined, {
        scope: "public",
      })
    ).json();
    expect(publicList.result.cacheScope).toBe("public");
  });

  it("lists tools in the same order every time", async () => {
    const lists: string[] = [];
    for (let i = 0; i < 3; i++)
      lists.push(
        JSON.stringify(
          (await (await handleMcp(modern("tools/list"), tools, named)).json())
            .result.tools,
        ),
      );
    expect(new Set(lists).size).toBe(1);
  });

  it("answers server/discover with every version, the capabilities and the instructions", async () => {
    const body = await (
      await handleMcp(modern("server/discover"), tools, named)
    ).json();
    expect(body.result).toMatchObject({
      resultType: "complete",
      supportedVersions: [
        "2026-07-28",
        "2025-11-25",
        "2025-06-18",
        "2025-03-26",
        "2024-11-05",
      ],
      capabilities: { tools: { listChanged: false } },
      instructions: "Use echo.",
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": server },
    });
    expect(body.result.ttlMs).toBeGreaterThanOrEqual(0);
  });

  it("calls a tool with resultType on the result, and errors as before", async () => {
    const call = await (
      await handleMcp(
        modern("tools/call", { name: "echo", arguments: { text: "hi" } }),
        tools,
        named,
      )
    ).json();
    expect(call.result.resultType).toBe("complete");
    expect(JSON.parse(call.result.content[0].text)).toEqual({ said: "hi" });
    expect(call.result._meta["io.modelcontextprotocol/serverInfo"]).toEqual(
      server,
    );
    const refused = await (
      await handleMcp(modern("tools/call", { name: "refuse" }), tools, named)
    ).json();
    expect(refused.result).toMatchObject({
      resultType: "complete",
      isError: true,
    });
    const unknown = await handleMcp(
      modern("tools/call", { name: "nope" }),
      tools,
      named,
    );
    expect(unknown.status).toBe(200);
    expect((await unknown.json()).error.code).toBe(-32602);
  });

  it("refuses a request whose id is null", async () => {
    const req = modern("tools/list");
    const body = { ...(await req.json()), id: null };
    const res = await handleMcp(
      new Request(req.url, {
        method: "POST",
        headers: req.headers,
        body: JSON.stringify(body),
      }),
      tools,
      named,
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe(-32600);
  });

  it("refuses headers that do not match the body with HeaderMismatch", async () => {
    const cases: Array<Record<string, string | null>> = [
      { "mcp-method": "tools/list" },
      { "mcp-method": null },
      { "mcp-name": "fail" },
      { "mcp-name": null },
      { "mcp-protocol-version": null },
      { "mcp-name": "=?base64?not base64?=" },
    ];
    for (const headers of cases) {
      const res = await handleMcp(
        modern(
          "tools/call",
          { name: "echo", arguments: { text: "x" } },
          { headers },
        ),
        tools,
        named,
      );
      expect(res.status, JSON.stringify(headers)).toBe(400);
      const body = await res.json();
      expect(body.error.code, JSON.stringify(headers)).toBe(-32020);
      expect(body.id).toBe(1);
    }
    // The header's version must be the body's.
    const other = await handleMcp(
      modern(
        "tools/list",
        {},
        { headers: { "mcp-protocol-version": "2025-06-18" } },
      ),
      tools,
      named,
    );
    expect(other.status).toBe(400);
    expect((await other.json()).error.code).toBe(-32020);
  });

  it("reads a Base64 Mcp-Name", async () => {
    const res = await handleMcp(
      modern(
        "tools/call",
        { name: "echo", arguments: { text: "x" } },
        {
          headers: {
            "mcp-name": `=?base64?${Buffer.from("echo").toString("base64")}?=`,
          },
        },
      ),
      tools,
      named,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).result.resultType).toBe("complete");
  });

  it("refuses an unknown version with the versions it supports", async () => {
    const unknown = {
      "io.modelcontextprotocol/protocolVersion": "2099-01-01",
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const res = await handleMcp(
      modern(
        "tools/list",
        {},
        {
          meta: unknown,
          headers: { "mcp-protocol-version": "2099-01-01" },
        },
      ),
      tools,
      named,
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.requested).toBe("2099-01-01");
    expect(body.error.data.supported).toContain("2026-07-28");
    expect(body.error.data.supported).toContain("2025-11-25");
    // Named in _meta only, the same answer.
    const metaOnly = await handleMcp(
      modern(
        "tools/list",
        {},
        {
          meta: unknown,
          headers: { "mcp-protocol-version": null },
        },
      ),
      tools,
      named,
    );
    expect(metaOnly.status).toBe(400);
    expect((await metaOnly.json()).error.code).toBe(-32022);
  });

  it("refuses a request without the version or capabilities in _meta", async () => {
    const noVersion = await handleMcp(
      modern(
        "tools/list",
        {},
        {
          meta: { "io.modelcontextprotocol/clientCapabilities": {} },
        },
      ),
      tools,
      named,
    );
    expect(noVersion.status).toBe(400);
    expect((await noVersion.json()).error.code).toBe(-32602);
    const noCapabilities = await handleMcp(
      modern(
        "tools/list",
        {},
        {
          meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      ),
      tools,
      named,
    );
    expect(noCapabilities.status).toBe(400);
    expect((await noCapabilities.json()).error.code).toBe(-32602);
  });

  it("answers a method it does not have with a 404, initialize and ping among them", async () => {
    for (const method of ["initialize", "ping", "resources/list"]) {
      const res = await handleMcp(modern(method), tools, named);
      expect(res.status, method).toBe(404);
      expect((await res.json()).error.code, method).toBe(-32601);
    }
  });

  it("takes one message per request, and a notification with a 202", async () => {
    const headers = {
      "content-type": "application/json",
      "mcp-protocol-version": "2026-07-28",
    };
    const batch = await handleMcp(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-method": "tools/list" },
        body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
      }),
      tools,
      named,
    );
    expect(batch.status).toBe(400);
    const note = await handleMcp(
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: { ...headers, "mcp-method": "notifications/cancelled" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
      tools,
      named,
    );
    expect(note.status).toBe(202);
  });

  it("keeps the rate limit", async () => {
    const res = await handleMcp(modern("tools/list"), tools, named, () => true);
    expect(res.status).toBe(429);
  });

  it("refuses an Origin no browser sends", async () => {
    const res = await handleMcp(
      modern("tools/list", {}, { headers: { origin: "null" } }),
      tools,
      named,
    );
    expect(res.status).toBe(403);
    const fine = await handleMcp(
      modern("tools/list", {}, { headers: { origin: "https://claude.ai" } }),
      tools,
      named,
    );
    expect(fine.status).toBe(200);
  });
});

describe("mcp before 2026-07-28", () => {
  it("initializes 2025-11-25, and answers a version it does not know with the newest it has", async () => {
    for (const [asked, given] of [
      ["2025-11-25", "2025-11-25"],
      ["2024-11-05", "2024-11-05"],
      ["2026-07-28", "2025-11-25"],
      ["1999-01-01", "2025-11-25"],
    ]) {
      const init = await (
        await handleMcp(
          post({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: asked },
          }),
          tools,
          server,
        )
      ).json();
      expect(init.result.protocolVersion, asked).toBe(given);
      expect(init.result.resultType).toBeUndefined();
    }
  });

  it("serves a request that names an older version in its header, and refuses a version it does not know", async () => {
    const legacy = (version: string) =>
      new Request("https://example.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": version,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const body = await (
      await handleMcp(legacy("2025-06-18"), tools, server)
    ).json();
    expect(body.result.tools).toHaveLength(3);
    // No 2026-07-28 fields on an older answer.
    expect(body.result.resultType).toBeUndefined();
    expect(body.result.ttlMs).toBeUndefined();
    const unknown = await handleMcp(legacy("2023-01-01"), tools, server);
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error.code).toBe(-32022);
  });
});

describe("appTools", () => {
  it("keeps the tools that name an app, with the app fixed and out of the schema", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const withApp: McpTool[] = [
      {
        name: "list_pages",
        description: "No app.",
        inputSchema: objectSchema({}),
        run: () => null,
      },
      {
        name: "get_issue",
        description: "An issue.",
        appArg: "app",
        inputSchema: objectSchema(
          {
            app: { type: "string", description: "The app." },
            id: { type: "string", description: "The issue." },
          },
          ["app", "id"],
        ),
        run: (args) => {
          seen.push(args);
          return "ok";
        },
      },
    ];
    const fixed = appTools(withApp, "ap1");
    expect(fixed.map((t) => t.name)).toEqual(["get_issue"]);
    expect(fixed[0].inputSchema).toEqual({
      type: "object",
      properties: { id: { type: "string", description: "The issue." } },
      required: ["id"],
      additionalProperties: false,
    });
    await fixed[0].run({ id: "i1", app: "another" });
    expect(seen).toEqual([{ id: "i1", app: "ap1" }]);
    // The original is left as it was.
    expect(withApp[1].inputSchema.required).toEqual(["app", "id"]);
  });
});

describe("mcpHeaderValue", () => {
  it("reads plain and Base64 values, and refuses what cannot be read", () => {
    expect(mcpHeaderValue(null)).toBeUndefined();
    expect(mcpHeaderValue("get_weather")).toBe("get_weather");
    expect(mcpHeaderValue("=?base64?SGVsbG8sIOS4lueVjA==?=")).toBe(
      "Hello, 世界",
    );
    expect(mcpHeaderValue("=?base64?IHBhZGRlZCA=?=")).toBe(" padded ");
    expect(mcpHeaderValue("=?base64?/w==?=")).toBeNull();
    expect(mcpHeaderValue("bad\u0001value")).toBeNull();
  });
});
