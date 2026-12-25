import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { testDestinationFor } from "@/lib/api-account";

export const dynamic = "force-dynamic";

/** Sends one test alert to the destination. A destination that refuses it answers sent: false with why. */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/alert-destinations/[destinationId]/test">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { destinationId } = await props.params;
    return apiJson(
      await testDestinationFor(getDrizzle(), caller, destinationId, Date.now()),
    );
  });
}
