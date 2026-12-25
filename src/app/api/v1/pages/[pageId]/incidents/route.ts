import { getDrizzle } from "@/db";
import {
  ApiError,
  apiJson,
  authenticate,
  callerPage,
  handle,
  incidentResource,
  internalArg,
  incidentMonitors,
  reminders,
  readJson,
  repeatOf,
  requireWrite,
  timestamp,
} from "@/lib/api";
import { auditKey } from "@/lib/audit";
import { openIncident, scheduleMaintenance } from "@/lib/incident-ops";
import { allIncidents, incidentView } from "@/lib/incidents";

export const dynamic = "force-dynamic";

export function GET(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/incidents">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const page = callerPage(caller, pageId);
    const url = new URL(request.url);
    const limit = Math.min(
      200,
      Math.max(
        1,
        Math.trunc(Number(url.searchParams.get("limit") ?? 50)) || 50,
      ),
    );
    const open = url.searchParams.get("open") === "true";
    const rows = allIncidents(getDrizzle(), page.id, limit, open);
    return apiJson({ incidents: rows.map(incidentResource) });
  });
}

/**
 * Opens an incident, or with kind "maintenance" plans a window. Subscribers
 * are told, the same as from the dashboard, unless a maintenance window is
 * posted with notify false: a deploy's three minutes are not worth a mail.
 */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/incidents">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    requireWrite(caller);
    const { pageId } = await props.params;
    const page = callerPage(caller, pageId);
    const body = await readJson(request);
    const db = getDrizzle();
    const now = Date.now();
    if (body.kind === "maintenance" && body.internal === true)
      throw new ApiError(
        400,
        "Maintenance windows cannot be internal.",
        "bad_request",
      );
    const named = incidentMonitors(body);
    const monitorIds = named.monitorIds ?? [];
    const result =
      body.kind === "maintenance"
        ? scheduleMaintenance(
            db,
            page,
            {
              title: String(body.title ?? ""),
              startsAt: timestamp(body.startsAt, "startsAt") ?? NaN,
              endsAt: timestamp(body.endsAt, "endsAt") ?? NaN,
              message: String(body.message ?? ""),
              monitorIds,
              quiet: body.notify === false,
              remind: reminders(body),
              repeat: repeatOf(body),
            },
            now,
          )
        : openIncident(
            db,
            page,
            {
              title: String(body.title ?? ""),
              status: String(body.status ?? "investigating"),
              impact: String(body.impact ?? "partial"),
              message: String(body.message ?? ""),
              monitorIds,
              monitorImpacts: named.monitorImpacts,
              startedAt: timestamp(body.startedAt, "startedAt"),
              resolvedAt: timestamp(body.resolvedAt, "resolvedAt"),
              notify: body.notify !== false,
              internal: internalArg(caller, body.internal),
            },
            now,
          );
    if ("error" in result) throw new ApiError(400, result.error, "bad_request");
    auditKey(
      caller,
      request,
      body.kind === "maintenance" ? "maintenance.scheduled" : "incident.opened",
      {
        type: "incident",
        id: result.incident.id,
        label: result.incident.title,
      },
      page.name,
    );
    const view = incidentView(db, result.incident.id);
    if (!view) throw new ApiError(500, "The incident vanished.", "internal");
    return apiJson({ incident: incidentResource(view) }, 201);
  });
}
