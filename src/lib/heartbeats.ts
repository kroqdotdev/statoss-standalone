import { eq } from "drizzle-orm";
import type { Db } from "@/db";
import { getSqlite } from "@/db";
import { monitor } from "@/db/schema";
import { getState } from "./checks";
import { checkMonitorNow } from "./scheduler";

/**
 * A heartbeat monitor's job said it ran: from its own ping URL, or as an
 * Opsgenie heartbeat ping through a source. A ping while the monitor is
 * down runs its check at once, so recovery does not wait for the next tick.
 */
export function recordPing(db: Db, monitorId: string, now: number): void {
  db.update(monitor)
    .set({ heartbeatLastAt: now })
    .where(eq(monitor.id, monitorId))
    .run();
  if (getState(getSqlite(), monitorId)?.status === "down") {
    checkMonitorNow(monitorId).catch((err: unknown) =>
      console.error("[heartbeat] recovery check failed", err),
    );
  }
}
