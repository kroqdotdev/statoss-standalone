import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { monitor } from "@/db/schema";
import { env } from "@/lib/env";
import { recordPing } from "@/lib/heartbeats";

export const dynamic = "force-dynamic";

/**
 * Where a heartbeat monitor's job pings. Any method works, so a cron
 * line can use curl or wget without flags. The token is the whole secret.
 * A ping while the monitor is down runs its check at once, so recovery
 * does not wait for the next tick.
 */
async function handle(
  _request: Request,
  props: RouteContext<"/api/heartbeat/[token]">,
) {
  const { token } = await props.params;
  const db = getDrizzle();
  const row = db
    .select({
      id: monitor.id,
      type: monitor.type,
      archivedAt: monitor.archivedAt,
    })
    .from(monitor)
    .where(eq(monitor.heartbeatToken, token))
    .get();
  if (!row || row.type !== "heartbeat")
    return new Response("Unknown heartbeat", {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  // The standby's copy is read-only; the job's next ping lands on the writer.
  if (env.readOnly)
    return new Response("Back in a moment", {
      status: 503,
      headers: { "cache-control": "no-store", "retry-after": "60" },
    });
  // Archived: the job's pings are taken and change nothing, so the job
  // itself does not start failing.
  if (row.archivedAt !== null)
    return new Response("archived", {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  recordPing(db, row.id, Date.now());
  return new Response("ok", {
    status: 200,
    headers: { "cache-control": "no-store" },
  });
}

export const GET = handle;
export const POST = handle;
export const HEAD = handle;
