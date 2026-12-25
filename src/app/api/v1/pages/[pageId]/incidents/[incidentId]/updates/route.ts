import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { postUpdateFor } from "@/lib/api-page-items";

export const dynamic = "force-dynamic";

/**
 * Posts an update. On an incident, status "resolved" closes it. On a
 * maintenance window, status "completed" ends it now.
 */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/incidents/[incidentId]/updates">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, incidentId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      { incident: postUpdateFor(caller, request, pageId, incidentId, body) },
      201,
    );
  });
}
