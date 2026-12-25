import type { ServerLimits } from "./server-limits";
import { getSqlite, type Db } from "@/db";
import type { Monitor } from "@/db/schema";
import { rateLimited } from "./api";
import { latestCheck } from "./checks";
import { describeFailure, formatCount } from "./format";
import { activeMonitorsByUser } from "./limits";
import { checkMonitorNow } from "./scheduler";

/**
 * "Check now": one check run by hand, as the dashboard's button does it and
 * as the API's check route does it, under the same rate limit.
 */

/**
 * Tests, "check now" and test alerts each make this server connect to a
 * target the owner typed in. Ten a minute per account is plenty for a
 * person and not enough to turn the buttons into a scanner.
 */
export function manualRunLimited(userId: string): boolean {
  return rateLimited(`manual:${userId}`, Date.now(), 10);
}

/** What a manual check found, in a sentence. */
export function checkNowMessage(
  latest: ReturnType<typeof latestCheck>,
): string {
  if (!latest) return "Checked.";
  return latest.ok
    ? `Passed${latest.statusCode ? `: ${latest.statusCode}` : ""}${
        latest.latencyMs !== null
          ? ` in ${formatCount(latest.latencyMs)} ms`
          : ""
      }${latest.remoteOk === 1 ? ", confirmed from the second location" : ""}.`
    : `Failed: ${describeFailure(latest.error, latest.statusCode)}. Recorded.`;
}

/**
 * Runs one check on a monitor right away and records it like the
 * scheduler would. The caller has checked `manualRunLimited`. A monitor the
 * server's limits have paused is not checked by hand either: a result now would read as
 * if the checks were running. Returns the refusal, or the newest result.
 */
export async function runMonitorNow(
  db: Db,
  teamId: string,
  limits: ServerLimits,
  row: Monitor,
): Promise<{ error: string } | { latest: ReturnType<typeof latestCheck> }> {
  if (row.archivedAt !== null)
    return { error: "This monitor is archived. Restore it to check it." };
  const active = activeMonitorsByUser(db, teamId, limits);
  if (row.type !== "component" && !active.get(row.pageId)?.has(row.id))
    return {
      error:
        "This monitor is over the server's monitor limit, so it is not checked.",
    };
  await checkMonitorNow(row.id);
  return { latest: latestCheck(getSqlite(), row.id) };
}
