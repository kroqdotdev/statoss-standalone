import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { listReleasesFor, queryArgs } from "@/lib/api-issues";

export const dynamic = "force-dynamic";

/** The key's apps' releases, newest first: ?apps=, cursor and limit. */
export function GET(request: Request) {
  return handle(() => {
    const caller = authenticate(request);
    return apiJson(
      listReleasesFor(getDrizzle(), caller, queryArgs(new URL(request.url))),
    );
  });
}
