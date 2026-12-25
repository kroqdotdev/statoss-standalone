import { unsubscribeResponse, slugBase } from "@/lib/page-routes";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/s/[slug]/unsubscribe">,
) {
  const { slug } = await props.params;
  const ctx = { page: findPageBySlug(slug), base: slugBase(slug) };
  return unsubscribeResponse(ctx, request);
}

export const GET = handle;
export const POST = handle;
