import { getDrizzle } from "@/db";
import {
  ApiError,
  apiJson,
  authenticate,
  callerPage,
  deployResource,
  handle,
  monitorIdList,
  readJson,
  requireWrite,
  timestamp,
} from "@/lib/api";
import { auditKey } from "@/lib/audit";
import { bumpDataVersion } from "@/lib/data-version";
import { listDeploys, recordDeploy } from "@/lib/deploys";

export const dynamic = "force-dynamic";

export function GET(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/deploys">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    const { pageId } = await props.params;
    const page = callerPage(caller, pageId);
    return apiJson({
      deploys: listDeploys(getDrizzle(), page.id).map(deployResource),
    });
  });
}

/** A deploy marker: version, optional url, note, time and monitors. */
export function POST(
  request: Request,
  props: RouteContext<"/api/v1/pages/[pageId]/deploys">,
) {
  return handle(async () => {
    const caller = authenticate(request);
    requireWrite(caller);
    const { pageId } = await props.params;
    const page = callerPage(caller, pageId);
    const body = await readJson(request);
    const result = recordDeploy(
      getDrizzle(),
      page.id,
      {
        version: String(body.version ?? ""),
        url:
          body.url === undefined || body.url === null ? null : String(body.url),
        note:
          body.note === undefined || body.note === null
            ? null
            : String(body.note),
        ts: timestamp(body.at, "at") ?? null,
        monitorIds: monitorIdList(body) ?? [],
      },
      Date.now(),
    );
    if ("error" in result) throw new ApiError(400, result.error, "bad_request");
    auditKey(
      caller,
      request,
      "deploy.marked",
      {
        type: "deploy",
        id: result.deploy.id,
        label: result.deploy.version,
      },
      page.name,
    );
    bumpDataVersion();
    return apiJson({ deploy: deployResource(result.deploy) }, 201);
  });
}
