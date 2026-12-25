import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { actOnPageAlert } from "@/lib/api-alerts";

export const dynamic = "force-dynamic";

/**
 * POST .../acknowledge, .../unacknowledge, .../resolve or .../snooze (with
 * minutes), each with an optional note.
 */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/alerts/[alertId]/[action]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, alertId, action } = await props.params;
    const body = await readJson(request);
    const note =
      typeof body.note === "string" && body.note.trim() !== ""
        ? body.note
        : null;
    return apiJson({
      alert: actOnPageAlert(
        caller,
        request,
        pageId,
        alertId,
        action,
        note,
        body.minutes,
      ),
    });
  });
}
