import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { orderMonitorsFor } from "@/lib/api-page-items";

export const dynamic = "force-dynamic";

/**
 * Sets the order of a page's monitors, and so of its groups: monitorIds
 * (every monitor on the page, once each) or groups (group names in order,
 * null for the monitors in no group).
 */
export function PUT(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/monitors/order">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const body = await readJson(request);
    const monitors = orderMonitorsFor(caller, request, pageId, body);
    return apiJson({ monitors });
  });
}
