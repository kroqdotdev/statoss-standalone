import { cachedLookup, colorValue } from "@/lib/app-schema";
import { teamApp, teamApps } from "@/lib/apps";
import { shortId } from "@/lib/issues";
import {
  notFoundResponse,
  routeJson,
  routeProblem,
  routeScope,
} from "@/lib/logs-area";
import { getLog, logContext, traceIssues } from "@/lib/logs";
import { msOf } from "@/lib/logs-view";

export const dynamic = "force-dynamic";

/**
 * One line opened in the Logs area: the line, the 25 lines either side of
 * it from its app and service, and the issues of its trace among the
 * team's apps.
 */
export async function GET(request: Request) {
  const scope = await routeScope(request, { appsRequired: false });
  if (scope instanceof Response) return scope;
  const { db, team, search } = scope;
  const app = teamApp(db, team.id, search.get("app") ?? "");
  if (!app) return notFoundResponse();
  try {
    const line = await getLog(db, app, search.get("id") ?? "");
    if (!line) return notFoundResponse();
    const [context, issues] = await Promise.all([
      logContext(db, app, line),
      line.traceId
        ? traceIssues(db, teamApps(db, team.id), line.traceId, msOf(line.time))
        : Promise.resolve([]),
    ]);
    return routeJson({
      line,
      before: context.before,
      after: context.after,
      issues: issues.map(({ issue, app: a }) => {
        const level = cachedLookup(db, a.id).level(issue.level);
        return {
          id: issue.id,
          shortId: shortId(a.slug, issue.num),
          title: issue.title,
          appName: a.name,
          level: {
            label: level.label,
            color: colorValue(level.color),
            like: level.like,
          },
          status: issue.status,
        };
      }),
    });
  } catch (err) {
    return routeProblem(err);
  }
}
