import { setting } from "./settings";

/**
 * What one team can have on this server. Every number is a setting
 * (src/lib/settings.ts) and set high: the limits are there for someone who
 * runs one server for several teams.
 */
export interface ServerLimits {
  pages: number;
  monitors: number;
  monitorsPerPage: number;
  /** How often a monitor is checked, unless its own interval is longer. */
  intervalSeconds: number;
  /** How long raw check results are kept: the failed-runs lists read from them. */
  retentionDays: number;
  /** How far back a page can look, from the rollups. */
  historyDays: number;
  /** Confirmed subscribers one page can have; 0 is no subscriptions. */
  subscribersPerPage: number;
  /** The most people a team holds. */
  maxTeam: number;
  /** Alert sources (integration keys); 0 is no on-call. */
  alertSources: number;
  errorsPerMonth: number;
  errorRetentionDays: number;
}

export function serverLimits(): ServerLimits {
  return {
    pages: setting("maxPages"),
    monitors: setting("maxMonitors"),
    monitorsPerPage: setting("maxMonitorsPerPage"),
    intervalSeconds: setting("checkIntervalSeconds"),
    retentionDays: setting("retentionDays"),
    historyDays: setting("historyDays"),
    subscribersPerPage: setting("maxSubscribers"),
    maxTeam: setting("maxTeam"),
    alertSources: setting("maxAlertSources"),
    errorsPerMonth: setting("errorsPerMonth"),
    errorRetentionDays: setting("errorRetentionDays"),
  };
}
