import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import {
  listIssuesFor,
  queryArgs,
  requireErrorsWrite,
  updateIssuesFor,
} from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/**
 * The issues of the key's apps, as the dashboard lists them: ?apps=,
 * environment, range, tab (or all), sort, q (the Issues search), cursor
 * and limit.
 */
export function GET(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    return apiJson(
      await listIssuesFor(
        getDrizzle(),
        caller,
        queryArgs(new URL(request.url)),
        Date.now(),
      ),
    );
  });
}

/**
 * Makes one change to {"issueIds": [...]}, up to 100: status,
 * resolveInNextRelease, priority, assignee or reviewed, as PATCH
 * /issues/{id} takes them. Every issue must be found, or nothing changes.
 */
export function PATCH(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    requireErrorsWrite(caller);
    const body = await readJson(request);
    return apiJson(updateIssuesFor(getDrizzle(), caller, body, Date.now()));
  });
}
