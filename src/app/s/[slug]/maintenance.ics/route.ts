import { calendarResponse, slugBase } from "@/lib/page-routes";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/s/[slug]/maintenance.ics">,
) {
  const { slug } = await props.params;
  const ctx = { page: findPageBySlug(slug), base: slugBase(slug) };
  return calendarResponse(ctx, request);
}

export const GET = handle;
