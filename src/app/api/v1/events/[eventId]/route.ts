import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { getEvent, queryArgs } from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/** One event's whole stored body, in ?app= or any app the key reaches. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/events/[eventId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { eventId } = await props.params;
    return apiJson(
      await getEvent(
        getDrizzle(),
        caller,
        eventId,
        queryArgs(new URL(request.url)),
      ),
    );
  });
}
