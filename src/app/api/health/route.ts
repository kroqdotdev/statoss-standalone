import { getSqlite } from "@/db";

export const dynamic = "force-dynamic";

/**
 * What a load balancer or the container's health check asks: 200 while the
 * server answers and its database can be read.
 */
export async function GET() {
  const headers = { "cache-control": "no-store" };
  try {
    getSqlite().prepare("SELECT 1").get();
    return new Response("ok", { headers });
  } catch (err) {
    console.error("[health] the database does not answer", err);
    return new Response("database unavailable", { status: 503, headers });
  }
}
