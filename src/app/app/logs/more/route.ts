import {
  readWindow,
  routeJson,
  routeProblem,
  routeScope,
} from "@/lib/logs-area";
import { cursorBefore, searchLogs } from "@/lib/logs";

export const dynamic = "force-dynamic";

/**
 * Older lines for the Logs area's list: the page's search and window,
 * below the last line it lists.
 */
export async function GET(request: Request) {
  const scope = await routeScope(request);
  if (scope instanceof Response) return scope;
  const window = readWindow(
    scope.search.get("from") ?? "",
    scope.search.get("to") ?? "",
  );
  const cursor = cursorBefore(scope.search.get("before") ?? "");
  if (!window || !cursor)
    return routeJson(
      { error: "Pass from, to and before.", code: "bad_request" },
      400,
    );
  try {
    const page = await searchLogs(scope.db, {
      apps: scope.apps,
      environment: scope.environment,
      query: scope.query,
      from: window.from,
      to: window.to,
      cursor,
    });
    return routeJson({ logs: page.logs, more: page.cursor !== null });
  } catch (err) {
    return routeProblem(err);
  }
}
