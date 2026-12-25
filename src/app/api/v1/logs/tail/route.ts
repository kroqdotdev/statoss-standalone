import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { queryArgs } from "@/lib/api-issues";
import { tailLogsFor } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

/**
 * Lines written after ?after= (the token the last call gave), oldest
 * first; without it, the newest 50 and a token. q, apps, environment and
 * limit as GET /logs.
 */
export function GET(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    return apiJson(
      await tailLogsFor(getDrizzle(), caller, queryArgs(new URL(request.url))),
    );
  });
}
