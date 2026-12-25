import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { resendDestinationFor } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** Mails an email destination its confirmation link again. */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/alert-destinations/[destinationId]/resend">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { destinationId } = await props.params;
    return apiJson(
      await resendDestinationFor(getDrizzle(), caller, destinationId),
    );
  });
}
