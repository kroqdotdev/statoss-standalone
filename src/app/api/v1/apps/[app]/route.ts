import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { confirmOf, getApp, removeAppFor, updateAppFor } from "@/lib/api-apps";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/apps/[app]">;

/** One app, by id or slug, with its DSN. */
export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    return apiJson(getApp(getDrizzle(), caller, app));
  });
}

/**
 * Changes the name, slug, platform, page, project or errorsShare; what the body
 * leaves out stays.
 */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    const body = await readJson(request);
    return apiJson(updateAppFor(getDrizzle(), caller, request, app, body));
  });
}

/**
 * Removes the app with its keys, alert rules and issues. Without
 * "confirm": true (or ?confirm=true), answers with what would go.
 */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    const result = removeAppFor(
      getDrizzle(),
      caller,
      request,
      app,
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
