import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { mergeIssuesFor, requireErrorsWrite } from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/**
 * Merges {"issueIds": [...]} of one app into the oldest. Without
 * "confirm": true it answers what it would do and changes nothing.
 */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    requireErrorsWrite(caller);
    const body = await readJson(request);
    return apiJson(
      mergeIssuesFor(getDrizzle(), caller, request, body, Date.now()),
    );
  });
}
