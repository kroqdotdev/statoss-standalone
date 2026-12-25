import { apiJson, authenticate, handle } from "@/lib/api";
import { checkMonitorFor } from "@/lib/api-page-items";

export const dynamic = "force-dynamic";

/**
 * Runs one check on the monitor now and records it. Twelve presses a minute for
 * the account, as with the dashboard's Check now.
 */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/monitors/[monitorId]/check">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, monitorId } = await props.params;
    const result = await checkMonitorFor(caller, pageId, monitorId);
    return apiJson(result);
  });
}
