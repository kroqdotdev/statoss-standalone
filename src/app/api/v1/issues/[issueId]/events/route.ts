import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { listIssueEvents, queryArgs } from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/** An issue's events, newest first: ?environment=, range, cursor and limit. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/issues/[issueId]/events">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { issueId } = await props.params;
    return apiJson(
      await listIssueEvents(
        getDrizzle(),
        caller,
        issueId,
        queryArgs(new URL(request.url)),
        Date.now(),
      ),
    );
  });
}
