import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { createAppFor } from "@/lib/api-apps";
import { appsInProject } from "@/lib/api-projects";
import { appResource } from "@/lib/api-schema";

export const dynamic = "force-dynamic";

/**
 * The apps the key reaches: all of the team's, or those on the key's page;
 * with ?project=<id or slug>, one project's.
 */
export function GET(request: Request) {
  return handle(() => {
    const caller = authenticate(request);
    return apiJson({
      apps: appsInProject(
        getDrizzle(),
        caller,
        new URL(request.url).searchParams.get("project"),
      ).map(appResource),
    });
  });
}

/** Makes an app with its first key: {"name", "platform", "pageId", "projectId"}. */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    const body = await readJson(request);
    return apiJson(
      createAppFor(getDrizzle(), caller, request, body, Date.now()),
      201,
    );
  });
}
