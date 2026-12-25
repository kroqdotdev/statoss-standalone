import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import {
  getIssue,
  queryArgs,
  requireErrorsWrite,
  updateIssue,
} from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/** An issue by id or short id, with its latest event in short, tags and activity. */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/issues/[issueId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { issueId } = await props.params;
    return apiJson(
      await getIssue(
        getDrizzle(),
        caller,
        issueId,
        queryArgs(new URL(request.url)),
        Date.now(),
      ),
    );
  });
}

/** Changes its status, priority or assignee, or resolves it in the next release. */
export function PATCH(
  request: Request,
  props: RouteContext<"/api/v1/issues/[issueId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    requireErrorsWrite(caller);
    const { issueId } = await props.params;
    const body = await readJson(request);
    return apiJson(
      updateIssue(getDrizzle(), caller, issueId, body, Date.now()),
    );
  });
}
