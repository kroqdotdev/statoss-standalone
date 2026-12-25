import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { onCallNow } from "@/lib/api-on-call";

export const dynamic = "force-dynamic";

/** Who is on call now: each schedule, and each policy level that pages for the page. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/on-call">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    return apiJson(onCallNow(getDrizzle(), caller, pageId, Date.now()));
  });
}
