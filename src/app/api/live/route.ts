import { getSqlite } from "@/db";

export const dynamic = "force-dynamic";

/**
 * Whether this process can serve at all: the container's own health check.
 * It opens the database and reads one row, so a missing, locked or
 * unreadable file makes the container unhealthy whatever role the box
 * plays. Which box should get traffic is /api/health's question, not this.
 */
export function GET() {
  const headers = { "cache-control": "no-store" };
  try {
    getSqlite().prepare("select 1").get();
    return new Response("ok", { status: 200, headers });
  } catch (err) {
    console.error("[live] database is not readable", err);
    return new Response("database not readable", { status: 500, headers });
  }
}
