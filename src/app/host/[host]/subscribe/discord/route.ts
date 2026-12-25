import { discordStartResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/subscribe/discord">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return discordStartResponse(ctx, request);
}

export const POST = handle;
