import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { getRelease, queryArgs } from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/**
 * A release by id, or by version with ?app=: its new, regressed and
 * resolved issues and its deploy marker.
 */
export function GET(
  request: Request,
  props: RouteContext<"/api/v1/releases/[releaseId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { releaseId } = await props.params;
    return apiJson(
      getRelease(
        getDrizzle(),
        caller,
        releaseId,
        queryArgs(new URL(request.url)),
      ),
    );
  });
}
