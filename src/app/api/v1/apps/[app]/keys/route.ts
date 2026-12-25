import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { addAppKey, listAppKeys, listQuery } from "@/lib/api-apps";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/apps/[app]/keys">;

/** The app's DSN keys, newest first, revoked ones too; ?limit= and ?cursor=. */
export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    return apiJson(listAppKeys(getDrizzle(), caller, app, listQuery(request)));
  });
}

/** Adds a key: {"label": "..."}. */
export function POST(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { app } = await props.params;
    const body = await readJson(request);
    return apiJson(
      addAppKey(getDrizzle(), caller, request, app, body, Date.now()),
      201,
    );
  });
}
