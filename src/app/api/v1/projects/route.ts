import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { createProjectFor, listProjects } from "@/lib/api-projects";

export const dynamic = "force-dynamic";

/** The projects the key reaches, by name, each with its pages and apps. */
export function GET(request: Request) {
  return handle(() => {
    const caller = authenticate(request);
    return apiJson(listProjects(getDrizzle(), caller));
  });
}

/** Makes a project: {"name"}. Only a key for every page makes one. */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    const body = await readJson(request);
    return apiJson(
      createProjectFor(getDrizzle(), caller, body, Date.now(), request),
      201,
    );
  });
}
