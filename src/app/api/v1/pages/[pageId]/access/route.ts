import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { getPageAccess, patchPageAccess } from "@/lib/api-pages";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/pages/[pageId]/access">;

/** Who can open the page. A password or its hash is never in the answer. */
export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    return apiJson({ access: getPageAccess(caller, pageId) });
  });
}

/**
 * Private on or off with the email domains it allows, a shared password,
 * the people on a private page's list, and signing every viewer out.
 */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const body = await readJson(request);
    return apiJson({
      access: await patchPageAccess(caller, request, pageId, body),
    });
  });
}
