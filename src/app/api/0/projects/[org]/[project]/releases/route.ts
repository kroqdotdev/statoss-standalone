import { getDrizzle } from "@/db";
import { readJson } from "@/lib/api";
import { ensureRelease } from "@/lib/releases";
import {
  callerApp,
  handleSentry,
  listReleases,
  releaseJson,
  sentryCaller,
  sentryError,
  sentryJson,
} from "@/lib/sentry-api";

/** sentry-cli releases list: the app's newest releases. */
export function GET(
  request: Request,
  ctx: RouteContext<"/api/0/projects/[org]/[project]/releases">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, false);
    const { project } = await ctx.params;
    return sentryJson(listReleases(getDrizzle(), caller, project));
  });
}

/** sentry-cli releases new: makes the release if the app has none of that version. */
export function POST(
  request: Request,
  ctx: RouteContext<"/api/0/projects/[org]/[project]/releases">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, true);
    const { project } = await ctx.params;
    const body = await readJson(request);
    const version = typeof body.version === "string" ? body.version.trim() : "";
    if (!version) return sentryError(400, "Name the release's version.");
    const db = getDrizzle();
    const a = callerApp(db, caller, project);
    return sentryJson(
      releaseJson(db, ensureRelease(db, a.id, version, Date.now()), a),
      201,
    );
  });
}
