import type { IncidentView } from "./incidents";
import { maintenancePhase } from "./incidents";
import type { IncidentImpact, MonitorStatus } from "./state";

/**
 * What the owner has said about a monitor's row, beside what its checks
 * say: an open incident's state for it, and whether a maintenance window
 * covers it now. The row shows the worse of an incident's state and its
 * checks; a window in progress shows "Under maintenance" instead of the
 * checks, which are not counted meanwhile.
 */
export interface Stated {
  /** The worst state an open incident gives the row, or null. */
  impact: Exclude<IncidentImpact, "none"> | null;
  /** When that incident began. */
  since: number | null;
  /** The incident behind the state, for the row's link. */
  incident: { id: string; title: string } | null;
  /** When the maintenance window covering the row now ends, or null. */
  maintenanceUntil: number | null;
}

const RANK = { none: 0, degraded: 1, partial: 2, major: 3 } as const;

/** What the page's open incidents and maintenance say about each monitor. */
export function statedByMonitor(
  current: IncidentView[],
  monitorIds: string[],
  now: number,
): Map<string, Stated> {
  const out = new Map<string, Stated>();
  const at = (id: string): Stated => {
    let s = out.get(id);
    if (!s) {
      s = { impact: null, since: null, incident: null, maintenanceUntil: null };
      out.set(id, s);
    }
    return s;
  };
  for (const view of current) {
    if (view.kind === "incident") {
      if (view.resolvedAt !== null) continue;
      for (const m of view.monitors) {
        if (m.impact === "none") continue;
        const s = at(m.id);
        if (s.impact === null || RANK[m.impact] > RANK[s.impact]) {
          s.impact = m.impact;
          s.since = view.startedAt;
          s.incident = { id: view.id, title: view.title };
        }
      }
    } else if (maintenancePhase(view, now) === "in-progress") {
      const covered =
        view.monitors.length === 0
          ? monitorIds
          : view.monitors.map((m) => m.id);
      for (const id of covered) {
        const s = at(id);
        s.maintenanceUntil = Math.max(
          s.maintenanceUntil ?? 0,
          view.endsAt ?? now,
        );
      }
    }
  }
  return out;
}

/** How bad a check status reads beside a stated state. */
const CHECK_RANK: Record<MonitorStatus, number> = {
  unknown: 0,
  up: 0,
  slow: 1,
  down: 3,
};

/**
 * What a row shows: its checks, the incident's state when that is worse
 * (an equal one keeps the checks' more exact words), or maintenance.
 */
export function shownState(
  status: MonitorStatus,
  stated: Stated | undefined,
): "checks" | "stated" | "maintenance" {
  if (stated?.impact && RANK[stated.impact] > CHECK_RANK[status])
    return "stated";
  if (stated?.maintenanceUntil) return "maintenance";
  return "checks";
}

/** A row's status as programs read it: the worse of its checks and its stated state. */
export function statusWithStated(
  status: MonitorStatus,
  stated: Stated | undefined,
): MonitorStatus {
  if (shownState(status, stated) !== "stated" || !stated?.impact) return status;
  return stated.impact === "degraded" ? "slow" : "down";
}
