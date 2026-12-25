import { getDrizzle } from "@/db";
import { readJson } from "@/lib/api";
import { ensureRelease } from "@/lib/releases";
import {
  callerApp,
  handleSentry,
  projectsOf,
  releaseJson,
  sentryCaller,
  sentryError,
  sentryJson,
} from "@/lib/sentry-api";

/** sentry-cli 3's releases new: the release for each app the body names. */
export function POST(
  request: Request,
  ctx: RouteContext<"/api/0/organizations/[org]/releases">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, true);
    await ctx.params;
    const body = await readJson(request);
    const version = typeof body.version === "string" ? body.version.trim() : "";
    const projects = projectsOf(body);
    if (!version) return sentryError(400, "Name the release's version.");
    if (!projects) return sentryError(400, "Name the app with --project.");
    const db = getDrizzle();
    const now = Date.now();
    const made = projects.map((slug) => {
      const a = callerApp(db, caller, slug);
      return { a, r: ensureRelease(db, a.id, version, now) };
    });
    return sentryJson(releaseJson(db, made[0].r, made[0].a), 201);
  });
}
