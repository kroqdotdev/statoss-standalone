import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { createAlertRule, listAlertRules, listQuery } from "@/lib/api-apps";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/apps/[app]/alert-rules">;

/** The app's issue alert rules, newest first; ?limit= and ?cursor=. */
export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    return apiJson(
      listAlertRules(getDrizzle(), caller, app, listQuery(request)),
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
      createAlertRule(getDrizzle(), caller, request, app, body, Date.now()),
      201,
    );
  });
}
