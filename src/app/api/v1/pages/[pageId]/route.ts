import {
  apiJson,
  authenticate,
  callerPage,
  handle,
  pageResource,
  readJson,
} from "@/lib/api";
import { patchPage, removePageFor } from "@/lib/api-pages";

export const dynamic = "force-dynamic";

export function GET(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    return apiJson({ page: pageResource(callerPage(caller, pageId)) });
  });
}

/** The words on the page, its address, how it looks.  */
export function PATCH(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const body = await readJson(request);
    return apiJson({ page: patchPage(caller, request, pageId, body) });
  });
}

/**
 * Deletes the page with everything under it. Only the team's owner and
 * admins do it, with `?confirm=<address>` (or "confirm" in the body); without
 * it, answers with what would go.
 */
export function DELETE(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const asked = new URL(request.url).searchParams.get("confirm");
    const confirm = asked ?? (await readJson(request)).confirm;
    const result = removePageFor(caller, request, pageId, confirm);
    if (!result.done) return apiJson(result);
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
