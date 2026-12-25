import { confirmResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/confirm">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return confirmResponse(ctx, request);
}

export const GET = handle;
export const POST = handle;
