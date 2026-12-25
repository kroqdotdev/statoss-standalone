import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle, readJson } from "@/lib/api";
import { queryArgs } from "@/lib/api-issues";
import { createViewFor, listViewsFor, requireViewsWrite } from "@/lib/api-logs";

export const dynamic = "force-dynamic";

/** The team's saved views, in ?area= (logs, issues or explore) or all. */
export function GET(request: Request) {
  return handle(() => {
    const caller = authenticate(request);
    return apiJson(
      listViewsFor(getDrizzle(), caller, queryArgs(new URL(request.url))),
    );
  });
}

/** Saves a view for the team: {"area", "name", "query", "filters"}. */
export function POST(request: Request) {
  return handle(async () => {
    const caller = authenticate(request);
    requireViewsWrite(caller);
    const body = await readJson(request);
    return apiJson(createViewFor(getDrizzle(), caller, body, Date.now()), 201);
  });
}
