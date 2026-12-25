import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { testPageAlertsFor } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** Sends one test alert to every destination the page sends to, as saved. */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/alert-settings/test">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    return apiJson(
      await testPageAlertsFor(getDrizzle(), caller, pageId, Date.now()),
    );
  });
}
