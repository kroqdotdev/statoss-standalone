import { mcpResponse, slugBase } from "@/lib/page-routes";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

async function handle(request: Request, props: RouteContext<"/s/[slug]/mcp">) {
  const { slug } = await props.params;
  const ctx = { page: findPageBySlug(slug), base: slugBase(slug) };
  return mcpResponse(ctx, request);
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
