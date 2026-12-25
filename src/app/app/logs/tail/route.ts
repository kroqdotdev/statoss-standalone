import { routeJson, routeProblem, routeScope } from "@/lib/logs-area";
import { tailLogs } from "@/lib/logs";

export const dynamic = "force-dynamic";

/**
 * Live tail for the Logs area: the lines written after the token, for the
 * team's apps named in the address. Asked every 2 seconds while the page
 * is open; the team and its logs are checked on each call.
 */
export async function GET(request: Request) {
  const scope = await routeScope(request);
  if (scope instanceof Response) return scope;
  try {
    const tail = await tailLogs(scope.db, {
      apps: scope.apps,
      environment: scope.environment,
      query: scope.query,
      after: scope.search.get("after"),
    });
    return routeJson(tail);
  } catch (err) {
    return routeProblem(err);
  }
}
