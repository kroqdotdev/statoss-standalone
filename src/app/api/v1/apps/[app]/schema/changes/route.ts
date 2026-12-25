import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { keyApp, schemaHistory } from "@/lib/api-schema";

export const dynamic = "force-dynamic";

/** The app's schema changes, newest first; ?limit= from 1 to 100, 20 unless given. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/apps/[app]/schema/changes">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    const db = getDrizzle();
    const a = keyApp(db, caller, app);
    const limit = new URL(request.url).searchParams.get("limit");
    return apiJson({ changes: schemaHistory(db, a, limit) });
  });
}
