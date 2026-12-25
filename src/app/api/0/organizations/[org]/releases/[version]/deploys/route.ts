import { getDrizzle } from "@/db";
import { readJson } from "@/lib/api";
import {
  deployRelease,
  handleSentry,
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

/** sentry-cli deploys new: a deploy marker on the pages of the release's apps. */
export function POST(
  request: Request,
  ctx: RouteContext<"/api/0/organizations/[org]/releases/[version]/deploys">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, true);
    const { version } = await ctx.params;
    return sentryJson(
      deployRelease(
        getDrizzle(),
        caller,
        versionOf(version),
        await readJson(request),
        Date.now(),
      ),
      201,
    );
  });
}
