import { apiJson, authenticate, handle } from "@/lib/api";
import { listPageAlerts } from "@/lib/api-alerts";

export const dynamic = "force-dynamic";

/** A page's open alerts, or ?status=resolved for the last 100 resolved. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/alerts">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const status = new URL(request.url).searchParams.get("status") ?? undefined;
    return apiJson({ alerts: listPageAlerts(caller, pageId, status) });
  });
}
