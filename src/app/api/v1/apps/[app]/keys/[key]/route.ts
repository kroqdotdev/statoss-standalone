import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { confirmOf, revokeAppKey, updateAppKey } from "@/lib/api-apps";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/apps/[app]/keys/[key]">;

/**
 * Changes a live key's allowed websites and events a minute; what the body
 * leaves out stays.
 */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, key } = await props.params;
    const body = await readJson(request);
    return apiJson(updateAppKey(getDrizzle(), caller, request, app, key, body));
  });
}

/**
 * Revokes a key; intake refuses what is sent with it from then on. Without
 * "confirm": true (or ?confirm=true), answers with what it would do.
 */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, key } = await props.params;
    const result = revokeAppKey(
      getDrizzle(),
      caller,
      request,
      app,
      key,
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
