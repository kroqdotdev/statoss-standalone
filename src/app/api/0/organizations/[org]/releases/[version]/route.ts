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

/** sentry-cli releases info (3.x, and 2.x without a project): the release, with each app that has it. */
export function GET(
  request: Request,
  ctx: RouteContext<"/api/0/organizations/[org]/releases/[version]">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, false);
    const { version } = await ctx.params;
    return sentryJson(releaseDetail(getDrizzle(), caller, versionOf(version)));
  });
}

/** sentry-cli releases finalize. */
export function PUT(
  request: Request,
  ctx: RouteContext<"/api/0/organizations/[org]/releases/[version]">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, true);
    const { version } = await ctx.params;
    return sentryJson(
      finalizeReleases(
        getDrizzle(),
        caller,
        versionOf(version),
        await readJson(request),
        Date.now(),
      ),
    );
  });
}
