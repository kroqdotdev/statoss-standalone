import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { queryArgs } from "@/lib/api-issues";
import { logVolumeFor } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

/** Lines per bucket by severity range: q, apps, environment, range or from and to. */
export function GET(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    return apiJson(
      await logVolumeFor(
        getDrizzle(),
        caller,
        queryArgs(new URL(request.url)),
        Date.now(),
      ),
    );
  });
}
