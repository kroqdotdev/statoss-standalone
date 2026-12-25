import { getDrizzle } from "@/db";
import { apiJson, authenticate, handle } from "@/lib/api";
import { listQuery } from "@/lib/api-apps";
import { listDashboards } from "@/lib/api-dashboards";

export const dynamic = "force-dynamic";

/** The team's own dashboards, newest first; ?limit= and ?cursor=. */
export function GET(request: Request) {
  return handle(() => {
    const caller = authenticate(request);
    return apiJson(listDashboards(getDrizzle(), caller, listQuery(request)));
  });
}
