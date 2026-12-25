import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { commentOnIssue, requireErrorsWrite } from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/** Adds {"body": "..."} to the issue's activity. */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/issues/[issueId]/comments">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    requireErrorsWrite(caller);
    const { issueId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      commentOnIssue(getDrizzle(), caller, issueId, body, Date.now()),
      201,
    );
  });
}
