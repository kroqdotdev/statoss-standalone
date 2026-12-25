import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { getAlertSettings, patchAlertSettings } from "@/lib/api-account";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/pages/[pageId]/alert-settings">;

/** When the page's alerts go out and to whom. */
export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    return apiJson(getAlertSettings(getDrizzle(), caller, pageId));
  });
}

/** Changes the page's alert settings; what is left out stays. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      patchAlertSettings(
        getDrizzle(),
        caller,
        request,
        pageId,
        body,
        Date.now(),
      ),
    );
  });
}
