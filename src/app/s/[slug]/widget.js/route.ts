import { widgetResponse, slugBase } from "@/lib/page-routes";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/s/[slug]/widget.js">,
) {
  const { slug } = await props.params;
  const ctx = { page: findPageBySlug(slug), base: slugBase(slug) };
  return widgetResponse(ctx);
}

export const GET = handle;
