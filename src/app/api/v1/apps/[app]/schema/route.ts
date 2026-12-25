import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { keyApp, schemaResource } from "@/lib/api-schema";

export const dynamic = "force-dynamic";

/** An app's levels, categories, fields and rules, with the version. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/apps/[app]/schema">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    const db = getDrizzle();
    return apiJson(schemaResource(db, keyApp(db, caller, app)));
  });
}
