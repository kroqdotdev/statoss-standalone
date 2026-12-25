import { checksResponse, slugBase } from "@/lib/page-routes";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  props: RouteContext<"/s/[slug]/checks">,
) {
  const { slug } = await props.params;
  const ctx = { page: findPageBySlug(slug), base: slugBase(slug) };
  return checksResponse(ctx, request);
}
