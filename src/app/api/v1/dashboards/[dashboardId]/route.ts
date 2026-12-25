import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { getDashboard } from "@/lib/api-dashboards";

export const dynamic = "force-dynamic";

/**
 * A dashboard with its widgets; ?data=1 adds each widget's numbers, over
 * ?range= (14d unless given) and ?environment=.
 */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/dashboards/[dashboardId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { dashboardId } = await props.params;
    const q = new URL(request.url).searchParams;
    return apiJson(
      await getDashboard(
        getDrizzle(),
        caller,
        dashboardId,
        {
          data: q.get("data"),
          range: q.get("range"),
          environment: q.get("environment"),
        },
        Date.now(),
      ),
    );
  });
}
