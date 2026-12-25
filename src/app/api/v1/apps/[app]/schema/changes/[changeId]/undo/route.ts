import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { undoSchema, writableApp } from "@/lib/api-schema";

export const dynamic = "force-dynamic";

/** Undoes one change, if nothing it touched changed since; a 409 otherwise. */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/apps/[app]/schema/changes/[changeId]/undo">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app, changeId } = await props.params;
    const db = getDrizzle();
    const a = writableApp(db, caller, app);
    return apiJson(
      undoSchema(db, caller, request, a, changeId, "api", Date.now()),
    );
  });
}
