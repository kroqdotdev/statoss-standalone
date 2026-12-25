import { apiJson, authenticate, handle } from "@/lib/api";
import { getPageAlert } from "@/lib/api-alerts";

export const dynamic = "force-dynamic";

/** One alert with the sender's details and its timeline. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/alerts/[alertId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, alertId } = await props.params;
    return apiJson({ alert: getPageAlert(caller, pageId, alertId) });
  });
}
