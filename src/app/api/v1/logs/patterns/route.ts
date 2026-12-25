import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { queryArgs } from "@/lib/api-issues";
import { logPatternsFor } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

/**
 * The commonest patterns, most lines first, each with its newest line:
 * q, apps, environment, range or from and to, and limit (up to 50).
 */
export function GET(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    return apiJson(
      await logPatternsFor(
        getDrizzle(),
        caller,
        queryArgs(new URL(request.url)),
        Date.now(),
      ),
    );
  });
}
