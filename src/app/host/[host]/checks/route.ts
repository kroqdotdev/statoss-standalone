import { checksResponse } from "@/lib/page-routes";
import { hostContext } from "@/lib/status-page-host";

export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  props: RouteContext<"/host/[host]/checks">,
) {
  const host = (await props.params).host.toLowerCase();
  const ctx = hostContext(host);
  return checksResponse(ctx, request);
}
