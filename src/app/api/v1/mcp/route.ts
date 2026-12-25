import { keyedMcp } from "@/lib/mcp-addresses";

export const dynamic = "force-dynamic";

/**
 * The keyed MCP endpoint: an agent with an API key or an OAuth access
 * token reads pages and, with write access, opens incidents, posts
 * updates, adds monitors and marks deploys. Stateless, JSON in and out.
 * /read and /apps/{app} below it are the narrower addresses.
 */
function handle(request: Request) {
  return keyedMcp(request, { kind: "all" });
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
