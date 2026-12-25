import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { queryArgs } from "@/lib/api-issues";
import { searchLogsFor } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

/**
 * Log lines that match, newest first: q (the Logs search), apps,
 * environment, range or from and to, cursor and limit.
 */
export function GET(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    return apiJson(
      await searchLogsFor(
        getDrizzle(),
        caller,
        queryArgs(new URL(request.url)),
        Date.now(),
      ),
    );
  });
}
