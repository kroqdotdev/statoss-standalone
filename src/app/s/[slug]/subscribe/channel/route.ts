import { channelSubscribeResponse, slugBase } from "@/lib/page-routes";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/s/[slug]/subscribe/channel">,
) {
  const { slug } = await props.params;
  const ctx = { page: findPageBySlug(slug), base: slugBase(slug) };
  return channelSubscribeResponse(ctx, request);
}

export const POST = handle;
