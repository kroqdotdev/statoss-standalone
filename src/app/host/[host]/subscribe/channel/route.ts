import { channelSubscribeResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/subscribe/channel">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return channelSubscribeResponse(ctx, request);
}

export const POST = handle;
