import { getDrizzle } from "@/db";
import {
  ApiError,
  apiError,
  authenticate,
  rateLimited,
  type Caller,
} from "./api";
import { keyApp } from "./api-schema";
import { appTools, handleMcp, type McpTool } from "./mcp";
import { callableTools, refused } from "./mcp-tools";

/*
 * The keyed MCP addresses:
 *
 * - /api/v1/mcp: everything the credential may do.
 * - /api/v1/mcp/read: only the tools that read, whatever the credential.
 * - /api/v1/mcp/apps/{app}: the tools of one app (an id or slug among the
 *   credential's apps), the app taken as given.
 *
 * Each takes an API key or an OAuth access token issued for it, and
 * answers both protocol eras (src/lib/mcp.ts).
 */

export type McpAddress =
  { kind: "all" } | { kind: "read" } | { kind: "app"; ref: string };

const SERVER = { name: "statoss", version: "1" };

/** The tools an address lists, and what it tells the client first. */
function addressTools(
  caller: Caller,
  request: Request,
  address: McpAddress,
): { tools: McpTool[]; instructions: string } {
  const tools = callableTools(caller, request);
  // A token held to one app has no page tools: it starts from its app.
  const start = caller.oauth?.appId
    ? "Start with list_apps to get the app's id."
    : "Start with list_pages to get page ids.";
  if (address.kind === "read")
    return {
      tools: tools.map((t) =>
        t.write && !t.hidden ? refused(t, "This address can only read.") : t,
      ),
      instructions: `StatOSS for this account, reading only. ${start}`,
    };
  if (address.kind === "app") {
    const app = keyApp(getDrizzle(), caller, address.ref);
    return {
      tools: appTools(tools, app.id),
      instructions: `StatOSS for the app ${app.name} (${app.slug}). Every tool here acts on this app.`,
    };
  }
  return {
    tools,
    instructions: `StatOSS status pages for this account. ${start} Write tools need a key with write access.`,
  };
}

/** Answers one request at a keyed MCP address. */
export async function keyedMcp(
  request: Request,
  address: McpAddress,
): Promise<Response> {
  try {
    const caller = authenticate(request);
    const { tools, instructions } = addressTools(caller, request, address);
    return handleMcp(
      request,
      tools,
      { ...SERVER, instructions },
      // authenticate charged one request; the rest of a batch costs the
      // same as that many requests.
      (n) => n > 1 && rateLimited(`key:${caller.key.id}`, Date.now(), n - 1),
      // The list depends on the credential: never for a shared cache.
      { scope: "private" },
    );
  } catch (err) {
    if (err instanceof ApiError)
      return apiError(err.status, err.message, err.code, err.headers);
    throw err;
  }
}
