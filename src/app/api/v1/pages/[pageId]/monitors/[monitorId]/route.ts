import { getDrizzle } from "@/db";
import {
  ApiError,
  apiJson,
  authenticate,
  callerPage,
  handle,
  monitorResource,
  readJson,
} from "@/lib/api";
import { deleteMonitorFor, updateMonitorFor } from "@/lib/api-page-items";
import { pageMonitor } from "@/lib/monitor-ops";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/pages/[pageId]/monitors/[monitorId]">;

export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, monitorId } = await props.params;
    const page = callerPage(caller, pageId);
    const row = pageMonitor(getDrizzle(), page.id, monitorId);
    if (!row)
      throw new ApiError(404, "No such monitor on this page.", "not_found");
    const found = monitorResource(row, caller);
    return apiJson({ monitor: found, checkpoint: found });
  });
}

/** Any field the create call takes; the type itself cannot change. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, monitorId } = await props.params;
    const body = await readJson(request);
    const changed = updateMonitorFor(caller, request, pageId, monitorId, body);
    return apiJson({ monitor: changed, checkpoint: changed });
  });
}

export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, monitorId } = await props.params;
    deleteMonitorFor(caller, request, pageId, monitorId);
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
