import { feedResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/feed.xml">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return feedResponse(ctx, request);
}

export const GET = handle;
