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
import { createMonitorFor } from "@/lib/api-page-items";
import { listArchivedMonitors, listMonitors } from "@/lib/monitor-ops";

/** `?archived=true` lists the archived monitors instead of the live ones. */
function archivedQuery(request: Request): boolean {
  const v = new URL(request.url).searchParams.get("archived");
  if (v === null || v === "false") return false;
  if (v === "true") return true;
  throw new ApiError(400, "archived is true or false.", "bad_request");
}

export const dynamic = "force-dynamic";

export function GET(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/monitors">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const page = callerPage(caller, pageId);
    const now = Date.now();
    const archived = archivedQuery(request);
    const monitors = (
      archived
        ? listArchivedMonitors(getDrizzle(), page.id)
        : listMonitors(getDrizzle(), page.id)
    ).map((m) => monitorResource(m, caller, now));
    return apiJson({ monitors, checkpoints: monitors });
  });
}

export function POST(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/monitors">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const body = await readJson(request);
    const created = createMonitorFor(caller, request, pageId, body);
    return apiJson({ monitor: created, checkpoint: created }, 201);
  });
}
