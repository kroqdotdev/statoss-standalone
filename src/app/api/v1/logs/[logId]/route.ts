import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { queryArgs } from "@/lib/api-issues";
import { getLogFor } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

/**
 * One line of the app ?app= names, with the 25 lines either side from its
 * app and service, and the issues of its trace.
 */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/logs/[logId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { logId } = await props.params;
    return apiJson(
      await getLogFor(
        getDrizzle(),
        caller,
        logId,
        queryArgs(new URL(request.url)),
      ),
    );
  });
}
