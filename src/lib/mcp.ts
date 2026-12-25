/**
 * A small Model Context Protocol server over Streamable HTTP, stateless:
 * every POST carries one JSON-RPC message (or, before 2026-07-28, a batch)
 * and gets its answer as JSON. No sessions, no server-sent events, no
 * dependency.
 *
 * Two eras on one endpoint, chosen per request ("dual-era" in the spec's
 * words). A request whose `_meta` names its protocol version, or whose
 * MCP-Protocol-Version header names 2026-07-28, is served as 2026-07-28:
 * no `initialize`, version and capabilities in every request's `_meta`,
 * `server/discover`, `resultType` on every result, caching hints on the
 * tool list, and the Mcp-Method and Mcp-Name headers checked against the
 * body. Anything else is served as before, `initialize` first, for
 * 2025-11-25 and older.
 */

/** Hints about a tool for the client (MCP 2025-06-18); not promises. */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>) => Promise<unknown> | unknown;
  /** True for tools that change things; a read-only caller is not shown them. */
  write?: boolean;
  /** Former names a call is still answered under. Not listed. */
  aliases?: string[];
  /** Left out of the tool list but answered when called: a refusal that says why. */
  hidden?: boolean;
  /** Over the hints every tool gets from `write`; see annotationsOf. */
  annotations?: McpToolAnnotations;
  /**
   * The argument that names an app (its id or slug), for a tool that works
   * within one app or can be held to one. At an app's own MCP address
   * (/api/v1/mcp/apps/{app}) only tools with one are listed, with the
   * argument fixed to that app and left out of the schema.
   */
  appArg?: string;
}

/**
 * The hints a tool is listed with: read-only unless it writes, a write
 * that only adds unless the tool says it changes or removes what is there,
 * and a closed world unless the tool says it publishes to a page's
 * visitors or subscribers, notifies people or reaches outside.
 */
export function annotationsOf(tool: McpTool): McpToolAnnotations {
  return {
    readOnlyHint: !tool.write,
    ...(tool.write ? { destructiveHint: false } : {}),
    openWorldHint: false,
    ...tool.annotations,
  };
}

/** The versions served statelessly, with per-request `_meta`. */
export const MODERN_VERSIONS = ["2026-07-28"];
/** The versions that begin with `initialize`, newest first. */
export const LEGACY_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
export const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
/** What `initialize` answers when asked for a version it does not know. */
export const MCP_PROTOCOL_VERSION = LEGACY_VERSIONS[0];

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER = "io.modelcontextprotocol/serverInfo";

/** Error codes the 2026-07-28 specification defines. */
export const HEADER_MISMATCH = -32020;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** Methods whose Mcp-Name header carries params.name or params.uri. */
const NAMED_METHODS = new Set(["tools/call", "resources/read", "prompts/get"]);

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown> | null;
}

/** Who answers, as `initialize` and every 2026-07-28 result say it. */
export interface McpServerInfo {
  name: string;
  version: string;
  instructions?: string;
}

/**
 * How long a client may keep the tool list (and discover's answer), and
 * whether a shared cache may hand it to others: "private" where the list
 * depends on the credential, "public" for a page anyone may read.
 */
export interface McpCaching {
  scope: "private" | "public";
  ttlMs?: number;
}

/** The tool lists change with a deploy or a page's name; five minutes is fresh enough. */
const LIST_TTL_MS = 5 * 60_000;

/** The most messages one POST may carry; each one can be a full tool call. */
export const MAX_BATCH = 20;

/**
 * Whether a tool threw on purpose: an ApiError (status and code) carries a
 * message meant for the client. Duck-typed so this file needs no imports.
 */
function meantForClient(err: unknown): err is Error {
  return (
    err instanceof Error &&
    typeof (err as { status?: unknown }).status === "number" &&
    typeof (err as { code?: unknown }).code === "string"
  );
}

function isRequest(value: unknown): value is JsonRpcRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
    typeof (value as { method?: unknown }).method === "string"
  );
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function result(id: JsonRpcRequest["id"], value: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result: value };
}

function failure(
  id: JsonRpcRequest["id"],
  code: number,
  message: string,
  data?: unknown,
) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

/** The text a tool answers with: JSON, pretty enough to read. */
function textContent(value: unknown) {
  return {
    content: [
      {
        type: "text",
        text:
          typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

function listTools(tools: McpTool[]) {
  // In the order given: the same list each time, so a client's cache and
  // a model's prompt cache keep working (2026-07-28: "deterministic order").
  return tools
    .filter((t) => !t.hidden)
    .map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: annotationsOf(t),
    }));
}

/** Runs a tool, with a refusal it meant as an error result and anything else hidden. */
async function callTool(
  tools: McpTool[],
  params: Record<string, unknown>,
): Promise<{ unknown: string } | Record<string, unknown>> {
  const name = String(params.name ?? "");
  const tool = tools.find((t) => t.name === name || t.aliases?.includes(name));
  if (!tool) return { unknown: name };
  const args = objectOf(params.arguments);
  try {
    return textContent(await tool.run(args));
  } catch (err) {
    // A refusal the tool meant (bad input, no such page, read-only key)
    // goes back as is. Anything else is a bug: logged here, and the
    // client gets no internals.
    const meant = meantForClient(err);
    if (!meant) console.error(`[mcp] ${name} failed`, err);
    return {
      ...textContent(
        meant ? err.message : "Something went wrong on the server.",
      ),
      isError: true,
    };
  }
}

/** A legacy message: `initialize` first, as before 2026-07-28. */
async function dispatchLegacy(
  message: JsonRpcRequest,
  tools: McpTool[],
  server: McpServerInfo,
): Promise<unknown | undefined> {
  const { id, method } = message;
  const params = objectOf(message.params);
  // A message without an id is a notification: it gets no answer, whatever
  // the method. Only requests are answered.
  if (id === undefined) return undefined;
  switch (method) {
    case "initialize": {
      const asked = String(params.protocolVersion ?? "");
      return result(id, {
        protocolVersion: LEGACY_VERSIONS.includes(asked)
          ? asked
          : MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: server.name, version: server.version },
        ...(server.instructions ? { instructions: server.instructions } : {}),
      });
    }
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: listTools(tools) });
    case "tools/call": {
      const called = await callTool(tools, params);
      if ("unknown" in called)
        return failure(id, -32602, `Unknown tool: ${called.unknown}`);
      return result(id, called);
    }
    default:
      return failure(id, -32601, `Method not found: ${method}`);
  }
}

/**
 * A header value as sent, decoded from the Base64 form the spec gives for
 * values that are not plain ASCII (`=?base64?...?=`). Undefined when the
 * header is missing, null when it cannot be read.
 */
export function mcpHeaderValue(raw: string | null): string | null | undefined {
  if (raw === null) return undefined;
  const encoded = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw);
  if (encoded) {
    const decoded = Buffer.from(encoded[1], "base64");
    // Base64 that does not round-trip, or bytes that are not UTF-8, is no value.
    if (decoded.toString("base64") !== encoded[1]) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(decoded);
    } catch {
      return null;
    }
  }
  return /^[\x20-\x7e\t]*$/.test(raw) ? raw : null;
}

/** A JSON answer with the status the 2026-07-28 transport asks for. */
function answer(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

/** One 2026-07-28 request: every check the transport asks for, then the method. */
async function handleModern(
  request: Request,
  message: unknown,
  tools: McpTool[],
  server: McpServerInfo,
  overLimit: (messages: number) => boolean,
  caching: McpCaching,
): Promise<Response> {
  if (!isRequest(message))
    return answer(failure(null, -32600, "Not a JSON-RPC 2.0 request."), 400);
  const { id, method } = message;
  const params = objectOf(message.params);
  const meta = objectOf(params._meta);
  // No client-to-server notification is defined over HTTP in 2026-07-28;
  // one that comes is taken and dropped.
  if (id === undefined) return new Response(null, { status: 202 });
  if (id === null)
    return answer(failure(null, -32600, "A request's id is not null."), 400);
  const version = meta[META_VERSION];
  if (typeof version !== "string")
    return answer(
      failure(id, -32602, `Every request carries ${META_VERSION} in _meta.`),
      400,
    );
  if (!MODERN_VERSIONS.includes(version))
    return answer(
      failure(
        id,
        UNSUPPORTED_PROTOCOL_VERSION,
        "Unsupported protocol version",
        {
          supported: SUPPORTED_VERSIONS,
          requested: version,
        },
      ),
      400,
    );
  if (
    typeof meta[META_CAPABILITIES] !== "object" ||
    meta[META_CAPABILITIES] === null
  )
    return answer(
      failure(
        id,
        -32602,
        `Every request carries ${META_CAPABILITIES} in _meta.`,
      ),
      400,
    );
  // The headers must say what the body says (Streamable HTTP, Server
  // Validation): a proxy may route on one and we act on the other.
  const mismatch = (text: string) =>
    answer(failure(id, HEADER_MISMATCH, `Header mismatch: ${text}`), 400);
  const headerVersion = request.headers.get("mcp-protocol-version");
  if (headerVersion === null)
    return mismatch("the MCP-Protocol-Version header is missing.");
  if (headerVersion !== version)
    return mismatch(
      `MCP-Protocol-Version is ${headerVersion}, the body says ${version}.`,
    );
  const headerMethod = mcpHeaderValue(request.headers.get("mcp-method"));
  if (headerMethod === undefined)
    return mismatch("the Mcp-Method header is missing.");
  if (headerMethod !== method)
    return mismatch(`Mcp-Method does not match the body's method ${method}.`);
  if (NAMED_METHODS.has(method)) {
    const headerName = mcpHeaderValue(request.headers.get("mcp-name"));
    const bodyName = params.name ?? params.uri;
    if (headerName === undefined)
      return mismatch("the Mcp-Name header is missing.");
    if (headerName === null)
      return mismatch("the Mcp-Name header cannot be read.");
    if (headerName !== String(bodyName ?? ""))
      return mismatch("Mcp-Name does not match the body.");
  }
  if (overLimit(1))
    return Response.json(failure(id, -32000, "Slow down: rate limited."), {
      status: 429,
      headers: { "cache-control": "no-store", "retry-after": "60" },
    });
  const serverMeta = {
    _meta: { [META_SERVER]: { name: server.name, version: server.version } },
  };
  const ttlMs = caching.ttlMs ?? LIST_TTL_MS;
  switch (method) {
    case "server/discover":
      return answer(
        result(id, {
          resultType: "complete",
          supportedVersions: SUPPORTED_VERSIONS,
          capabilities: { tools: { listChanged: false } },
          ...(server.instructions ? { instructions: server.instructions } : {}),
          ttlMs,
          cacheScope: caching.scope,
          ...serverMeta,
        }),
      );
    case "tools/list":
      return answer(
        result(id, {
          resultType: "complete",
          tools: listTools(tools),
          ttlMs,
          cacheScope: caching.scope,
          ...serverMeta,
        }),
      );
    case "tools/call": {
      const called = await callTool(tools, params);
      if ("unknown" in called)
        return answer(failure(id, -32602, `Unknown tool: ${called.unknown}`));
      return answer(
        result(id, { resultType: "complete", ...called, ...serverMeta }),
      );
    }
    default:
      // The transport's rule for a method the server does not implement.
      return answer(failure(id, -32601, `Method not found: ${method}`), 404);
  }
}

/**
 * Whether an Origin header is one a browser could have sent. The spec
 * asks servers to refuse an invalid one with a 403; every credential here
 * is a bearer token, so any real origin may call.
 */
function validOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.host !== "" || url.origin !== "null";
  } catch {
    return false;
  }
}

/** The protocol version a message's `_meta` names, if any. */
function metaVersion(message: unknown): string | undefined {
  if (!isRequest(message)) return undefined;
  const version = objectOf(objectOf(message.params)._meta)[META_VERSION];
  return typeof version === "string" ? version : undefined;
}

/** Answers one MCP request. GET and DELETE are refused: nothing here streams. */
export async function handleMcp(
  request: Request,
  tools: McpTool[],
  server: McpServerInfo,
  /**
   * Called with how many messages the request carries; true means the
   * caller is over its limit and gets a 429. Each message can be a full
   * tool call, so a batch costs as much as that many requests.
   */
  overLimit: (messages: number) => boolean = () => false,
  caching: McpCaching = { scope: "private" },
): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (request.method !== "POST")
    return new Response("Send JSON-RPC by POST.", {
      status: 405,
      headers: { ...headers, allow: "POST" },
    });
  const origin = request.headers.get("origin");
  if (origin !== null && !validOrigin(origin))
    return Response.json(failure(null, -32600, "That Origin is not valid."), {
      status: 403,
      headers,
    });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(failure(null, -32700, "The body is not JSON."), {
      status: 400,
      headers,
    });
  }
  const single = Array.isArray(body) ? undefined : body;
  const singleId = isRequest(single) ? single.id : null;
  const headerVersion = request.headers.get("mcp-protocol-version");
  if (headerVersion !== null && !SUPPORTED_VERSIONS.includes(headerVersion))
    return Response.json(
      failure(
        singleId,
        UNSUPPORTED_PROTOCOL_VERSION,
        "Unsupported protocol version",
        {
          supported: SUPPORTED_VERSIONS,
          requested: headerVersion,
        },
      ),
      { status: 400, headers },
    );
  // A legacy client may still put a legacy version in _meta; only a version
  // that is not a legacy one makes the request a 2026-07-28 one.
  const asked = metaVersion(single);
  const modern =
    (headerVersion !== null && MODERN_VERSIONS.includes(headerVersion)) ||
    (asked !== undefined && !LEGACY_VERSIONS.includes(asked));
  if (modern) {
    if (Array.isArray(body))
      return Response.json(
        failure(
          null,
          -32600,
          "One JSON-RPC message per request in 2026-07-28.",
        ),
        { status: 400, headers },
      );
    return handleModern(request, body, tools, server, overLimit, caching);
  }
  const messages = Array.isArray(body) ? body : [body];
  if (messages.length === 0)
    return Response.json(failure(null, -32600, "Empty batch."), {
      status: 400,
      headers,
    });
  if (messages.length > MAX_BATCH)
    return Response.json(
      failure(null, -32600, `At most ${MAX_BATCH} messages per request.`),
      { status: 400, headers },
    );
  if (overLimit(messages.length))
    return Response.json(failure(null, -32000, "Slow down: rate limited."), {
      status: 429,
      headers: { ...headers, "retry-after": "60" },
    });
  const answers: unknown[] = [];
  for (const message of messages) {
    if (!isRequest(message)) {
      answers.push(failure(null, -32600, "Not a JSON-RPC 2.0 request."));
      continue;
    }
    const answered = await dispatchLegacy(message, tools, server);
    if (answered !== undefined) answers.push(answered);
  }
  if (answers.length === 0) return new Response(null, { status: 202, headers });
  return Response.json(Array.isArray(body) ? answers : answers[0], { headers });
}

/** JSON Schema for an object with these string properties. */
export function objectSchema(
  properties: Record<
    string,
    {
      type: string | string[];
      description: string;
      enum?: string[];
      items?: unknown;
      additionalProperties?: unknown;
    }
  >,
  required: string[] = [],
): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}

/**
 * The tools of one app: those that name an app, with that argument fixed
 * to `appId` and left out of the schema, in the order given.
 */
export function appTools(tools: McpTool[], appId: string): McpTool[] {
  return tools.flatMap((tool) => {
    const arg = tool.appArg;
    if (!arg) return [];
    const schema = tool.inputSchema as {
      properties?: Record<string, unknown>;
      required?: unknown;
    };
    const properties = Object.fromEntries(
      Object.entries(schema.properties ?? {}).filter(([k]) => k !== arg),
    );
    const required = Array.isArray(schema.required)
      ? schema.required.filter((r) => r !== arg)
      : [];
    return [
      {
        ...tool,
        inputSchema: { ...tool.inputSchema, properties, required },
        run: (args: Record<string, unknown>) =>
          tool.run({ ...args, [arg]: appId }),
      },
    ];
  });
}
