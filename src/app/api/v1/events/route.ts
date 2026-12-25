import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { queryArgs, searchEvents } from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/**
 * Events as Explore finds them, newest first: ?apps=, environment, range,
 * level, category, field=key:value, q, cursor and limit.
 */
export function GET(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    return apiJson(
      await searchEvents(
        getDrizzle(),
        caller,
        queryArgs(new URL(request.url)),
        Date.now(),
      ),
    );
  });
}
