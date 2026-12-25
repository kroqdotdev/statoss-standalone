import { assetResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/favicon">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return assetResponse(ctx, "favicon", request);
}

export const GET = handle;
