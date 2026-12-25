import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import {
  confirmOf,
  getAlertRule,
  removeAlertRule,
  updateAlertRule,
} from "@/lib/api-apps";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/apps/[app]/alert-rules/[ruleId]">;

export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, ruleId } = await props.params;
    return apiJson(getAlertRule(getDrizzle(), caller, app, ruleId));
  });
}

/** Changes the rule; what the body leaves out stays. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, ruleId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      updateAlertRule(getDrizzle(), caller, request, app, ruleId, body),
    );
  });
}

/**
 * Removes the rule and resolves its open alerts. Without "confirm": true
 * (or ?confirm=true), answers with what it would do.
 */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, ruleId } = await props.params;
    const result = removeAlertRule(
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
