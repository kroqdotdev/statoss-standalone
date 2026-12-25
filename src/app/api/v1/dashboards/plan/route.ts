import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { planDashboardChange } from "@/lib/api-dashboards";

export const dynamic = "force-dynamic";

/**
 * Checks {"dashboardId", "changes": [...]}, or changes that start with
 * create_dashboard, without making them; apply takes the handle.
 */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    const body = await readJson(request);
    return apiJson(planDashboardChange(getDrizzle(), caller, body, Date.now()));
  });
}
