import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { planSchema, writableApp } from "@/lib/api-schema";

export const dynamic = "force-dynamic";

/**
 * Checks {"changes": [...]}, or a whole schema as {"desired": {...},
 * "prune": false}, without making them; apply takes the handle.
 */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/apps/[app]/schema/plan">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    const db = getDrizzle();
    const a = writableApp(db, caller, app);
    const body = await readJson(request);
    return apiJson(planSchema(db, caller, a, body, Date.now()));
  });
}
