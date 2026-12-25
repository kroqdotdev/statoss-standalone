import { opsgenieRequest } from "@/lib/intake-routes";

export const dynamic = "force-dynamic";

/** Opsgenie's request status, served at api.<root>/v2/alerts/requests/{id}. */
export async function GET(
  request: Request,
  props: RouteContext<"/api/intake/opsgenie/v2/alerts/requests/[requestId]">,
) {
  const { requestId } = await props.params;
  return opsgenieRequest(request, requestId);
}
