import { keyedMcp } from "@/lib/mcp-addresses";

export const dynamic = "force-dynamic";

/**
 * The keyed MCP endpoint for one app, an id or slug among the
 * credential's apps: only the tools that name an app, that app taken as
 * given. Another team's app, or one the credential does not reach, is a 404.
 */
export async function POST(
  request: Request,
  props: RouteContext<"/api/v1/mcp/apps/[app]">,
) {
  const { app } = await props.params;
  return keyedMcp(request, { kind: "app", ref: app });
}
