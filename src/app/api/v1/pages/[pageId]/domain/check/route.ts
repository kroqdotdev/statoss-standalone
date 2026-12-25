import { apiJson, authenticate, callerPage, handle } from "@/lib/api";
import { domainView } from "@/lib/page-domain";

export const dynamic = "force-dynamic";

/**
 * Where the page's domain stands. A saved domain is served at once, so
 * there is nothing to look up; kept so scripts written for the hosted
 * service, which checked DNS here, still get an answer.
 */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/domain/check">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    return apiJson({ domain: domainView(callerPage(caller, pageId)) });
  });
}
