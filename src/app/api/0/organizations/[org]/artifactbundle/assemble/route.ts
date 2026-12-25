import { getDrizzle } from "@/db";
import { readJson } from "@/lib/api";
import { clickhouse } from "@/lib/clickhouse";
import {
  assemble,
  assembleInput,
  handleSentry,
  sentryCaller,
  sentryError,
  sentryJson,
} from "@/lib/sentry-api";

/** Puts an uploaded artifact bundle together and stores its source maps. */
export function POST(
  request: Request,
  ctx: RouteContext<"/api/0/organizations/[org]/artifactbundle/assemble">,
) {
  return handleSentry(async () => {
    const caller = sentryCaller(request, true);
    await ctx.params;
    const input = assembleInput(await readJson(request));
    const ch = clickhouse();
    if (!ch) return sentryError(503, "Source maps cannot be stored here.");
    return sentryJson(
      await assemble(getDrizzle(), ch, caller, input, Date.now()),
    );
  });
}
