import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { queryArgs } from "@/lib/api-issues";
import { logFacetsFor } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

/**
 * Counts by level, app, service and environment, and the commonest attribute
 * keys with their values: q, apps, environment, range or from and to.
 */
export function GET(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    return apiJson(
      await logFacetsFor(
        getDrizzle(),
        caller,
        queryArgs(new URL(request.url)),
        Date.now(),
      ),
    );
  });
}
