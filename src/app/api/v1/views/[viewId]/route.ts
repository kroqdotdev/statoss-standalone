import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { confirmOf } from "@/lib/api-apps";
import {
  removeViewFor,
  requireViewsWrite,
  updateViewFor,
} from "@/lib/api-logs";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/views/[viewId]">;

/** Changes the view's name, query or filters; filters are replaced whole. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    requireViewsWrite(caller);
    const { viewId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      updateViewFor(getDrizzle(), caller, viewId, body, Date.now()),
    );
  });
}

/**
 * Removes the view for the whole team. Without "confirm": true (or
 * ?confirm=true), answers with what it would do.
 */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    requireViewsWrite(caller);
    const { viewId } = await props.params;
    const result = removeViewFor(
      getDrizzle(),
      caller,
      viewId,
      await confirmOf(request),
    );
    if (!result.done) return apiJson(result);
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
