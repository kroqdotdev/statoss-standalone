import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { listQuery } from "@/lib/api-apps";
import { createLogAlert, listLogAlerts } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/apps/[app]/log-alerts">;

/** The app's log alert rules, newest first; ?limit= and ?cursor=. */
export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    return apiJson(
      listLogAlerts(getDrizzle(), caller, app, listQuery(request)),
    );
  });
}

/** Makes a rule; what the body leaves out takes the default rule's. */
export function POST(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    const body = await readJson(request);
    return apiJson(
      await createLogAlert(
        getDrizzle(),
        caller,
        request,
        app,
        body,
        Date.now(),
      ),
      201,
    );
  });
}
