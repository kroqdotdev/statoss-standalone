import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import {
  getProject,
  removeProjectFor,
  updateProjectFor,
} from "@/lib/api-projects";

export const dynamic = "force-dynamic";

type Ctx = RouteContext<"/api/v1/projects/[project]">;

/** One project, by id or slug, with its pages and apps. */
export function GET(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { project } = await props.params;
    return apiJson(getProject(getDrizzle(), caller, project));
  });
}

/** Changes the name, slug or hue; what the body leaves out stays. */
export function PATCH(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { project } = await props.params;
    const body = await readJson(request);
    return apiJson(
      updateProjectFor(getDrizzle(), caller, project, body, request),
    );
  });
}

/** Removes a project with no page and no app in it; any other is a 409. */
export function DELETE(request: Request, props: Ctx) {
  return handle(async () => {
    const caller = authenticate(request);
    const { project } = await props.params;
    removeProjectFor(getDrizzle(), caller, project, request);
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "no-store" },
    });
  });
}
