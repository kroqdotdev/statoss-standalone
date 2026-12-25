import { getDrizzle } from "@/db";
import {
  ApiError,
  authenticate,
  callerPage,
  handle,
  requireWrite,
} from "@/lib/api";
import { auditKey } from "@/lib/audit";
import { bumpDataVersion } from "@/lib/data-version";
import { deleteDeploy } from "@/lib/deploys";

export const dynamic = "force-dynamic";

export function DELETE(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/deploys/[deployId]">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    requireWrite(caller);
    const { pageId, deployId } = await props.params;
    const page = callerPage(caller, pageId);
    if (!deleteDeploy(getDrizzle(), page.id, deployId))
      throw new ApiError(404, "No such deploy on this page.", "not_found");
    auditKey(
      caller,
      request,
      "deploy.removed",
      { type: "deploy", id: deployId },
      page.name,
    );
    bumpDataVersion();
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
