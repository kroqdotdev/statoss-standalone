import { getDrizzle } from "@/db";
import { readJson } from "@/lib/api";
import {
  finalizeReleases,
  handleSentry,
  releaseDetail,
  sentryCaller,
  sentryJson,
} from "@/lib/sentry-api";

function versionOf(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** sentry-cli 2's releases info with a project set: that app's release. */
export function GET(
  request: Request,
  ctx: RouteContext<"/api/0/projects/[org]/[project]/releases/[version]">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, false);
    const { project, version } = await ctx.params;
    return sentryJson(
      releaseDetail(getDrizzle(), caller, versionOf(version), [project]),
    );
  });
}

/** sentry-cli 2's releases finalize with a project set: that app's release. */
export function PUT(
  request: Request,
  ctx: RouteContext<"/api/0/projects/[org]/[project]/releases/[version]">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, true);
    const { project, version } = await ctx.params;
    return sentryJson(
      finalizeReleases(
        getDrizzle(),
        caller,
        versionOf(version),
        await readJson(request),
        Date.now(),
        [project],
      ),
    );
  });
}
