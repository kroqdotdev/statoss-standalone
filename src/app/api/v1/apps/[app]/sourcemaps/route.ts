import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { listSourceMaps, queryArgs } from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/** The app's source map bundles, newest first: ?release=, cursor and limit. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/apps/[app]/sourcemaps">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    return apiJson(
      listSourceMaps(
        getDrizzle(),
        caller,
        app,
        queryArgs(new URL(request.url)),
      ),
    );
  });
}
