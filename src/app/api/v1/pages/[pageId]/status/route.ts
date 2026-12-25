import { apiJson, authenticate, callerPage, handle } from "@/lib/api";
import { statusJson } from "@/lib/public-feeds";
import { findPageBySlug } from "@/lib/status-data";

export const dynamic = "force-dynamic";

/** The same document as the page's public status.json, whatever its password. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/status">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const page = callerPage(caller, pageId);
    const full = findPageBySlug(page.slug);
    if (!full)
      return apiJson(
        { error: { code: "not_found", message: "No such page." } },
        404,
      );
    return apiJson(statusJson(full, Date.now()));
  });
}
