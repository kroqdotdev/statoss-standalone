import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { applyDashboardChange } from "@/lib/api-dashboards";

export const dynamic = "force-dynamic";

/** Applies a plan by {"handle": "..."}, if the dashboard has not changed since. */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    const body = await readJson(request);
    return apiJson(
      applyDashboardChange(
        getDrizzle(),
        caller,
        request,
        body.handle,
        Date.now(),
      ),
    );
  });
}
