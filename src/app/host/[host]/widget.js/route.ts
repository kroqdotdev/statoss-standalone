import { widgetResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

async function handle(
  request: Request,
  props: RouteContext<"/host/[host]/widget.js">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return widgetResponse(ctx);
}

export const GET = handle;
