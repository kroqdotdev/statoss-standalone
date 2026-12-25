import { getDrizzle } from "@/db";
import {
  ApiError,
  apiJson,
  authenticate,
  callerPage,
  handle,
  incidentResource,
  readJson,
} from "@/lib/api";
import { deleteIncidentFor, updateIncidentFor } from "@/lib/api-page-items";
import { pageIncident } from "@/lib/incident-ops";
import { incidentView } from "@/lib/incidents";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/pages/[pageId]/incidents/[incidentId]">;

export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, incidentId } = await props.params;
    const page = callerPage(caller, pageId);
    const row = pageIncident(getDrizzle(), page.id, incidentId);
    if (!row)
      throw new ApiError(404, "No such incident on this page.", "not_found");
    const view = incidentView(getDrizzle(), row.id);
    return apiJson({ incident: view ? incidentResource(view) : null });
  });
}

/** Title, impact, the window, the monitors, the post-mortem. Posts nothing. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, incidentId } = await props.params;
    const body = await readJson(request);
    return apiJson({
      incident: updateIncidentFor(caller, request, pageId, incidentId, body),
    });
  });
}

export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, incidentId } = await props.params;
    deleteIncidentFor(caller, request, pageId, incidentId);
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
