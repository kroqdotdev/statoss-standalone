import { badgeJsonResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/badge.json">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return badgeJsonResponse(ctx, request);
}

export const GET = handle;
