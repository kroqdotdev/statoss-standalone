import { mcpResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/mcp">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return mcpResponse(ctx, request);
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
