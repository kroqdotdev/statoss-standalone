import { isNull } from "drizzle-orm";
import { monitor } from "@/db/schema";

/**
 * A monitor that is not archived. An archived one keeps its row and its
 * history but is off the page, unchecked and outside the server's counts, so
 * every read for those adds this. Raw SQL says the same with
 * LIVE_MONITOR_SQL on the alias m.
 */
export const liveMonitor = isNull(monitor.archivedAt);

/** liveMonitor for raw SQL that names the monitor table m. */
export const LIVE_MONITOR_SQL = "m.archived_at IS NULL";
