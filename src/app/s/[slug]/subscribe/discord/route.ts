import { discordStartResponse, slugBase } from "@/lib/page-routes";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/s/[slug]/subscribe/discord">,
) {
  const { slug } = await props.params;
  const ctx = { page: findPageBySlug(slug), base: slugBase(slug) };
  return discordStartResponse(ctx, request);
}

export const POST = handle;
