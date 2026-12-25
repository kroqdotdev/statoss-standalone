import { getDrizzle } from "@/db";
import { authenticate, handle } from "@/lib/api";
import { noContent, removeSubscriberFor } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** Removes the subscriber from the page. */
export function DELETE(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/subscribers/[subscriberId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId, subscriberId } = await props.params;
    removeSubscriberFor(getDrizzle(), caller, request, pageId, subscriberId);
    return noContent();
  });
}
