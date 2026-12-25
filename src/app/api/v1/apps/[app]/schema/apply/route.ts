import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { applySchema, writableApp } from "@/lib/api-schema";

export const dynamic = "force-dynamic";

/** Applies a plan by {"handle": "..."}, if the schema has not changed since. */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/apps/[app]/schema/apply">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    const db = getDrizzle();
    const a = writableApp(db, caller, app);
    const body = await readJson(request);
    return apiJson(
      applySchema(db, caller, request, a, body.handle, "api", Date.now()),
    );
  });
}
