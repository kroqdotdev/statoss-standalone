import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { confirmOf } from "@/lib/api-apps";
import { getLogAlert, removeLogAlert, updateLogAlert } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/apps/[app]/log-alerts/[ruleId]">;

export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, ruleId } = await props.params;
    return apiJson(getLogAlert(getDrizzle(), caller, app, ruleId));
  });
}

/** Changes the rule; what the body leaves out stays. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, ruleId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      await updateLogAlert(
        getDrizzle(),
        caller,
        request,
        app,
        ruleId,
        body,
        Date.now(),
      ),
    );
  });
}

/**
 * Removes the rule and resolves its open alert. Without "confirm": true
 * (or ?confirm=true), answers with what it would do.
 */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, ruleId } = await props.params;
    const result = removeLogAlert(
      getDrizzle(),
      caller,
      request,
      app,
      ruleId,
      await confirmOf(request),
      Date.now(),
    );
    if (!result.done) return apiJson(result);
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
