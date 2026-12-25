/**
 * What happened to what was sent, counted per app, minute, category,
 * outcome and reason in memory, and written to errors.outcomes once each
 * minute is over (a SummingMergeTree, so a minute written twice adds up).
 *
 * Outcomes: accepted, filtered (taken but not kept, or refused for the
 * website it came from), rate_limited (the key's rate, the app's share of
 * the month or the team's quota), invalid (unreadable or too large) and
 * client_discard (what SDKs said they dropped).
 *
 * The accepted counts are what the quotas reload from, so they are kept
 * apart and never capped: there is one per app, minute and the few
 * categories intake accepts, and only a valid key adds to them. The rest
 * are capped per app and minute, and in all, so no app, and no SDK's
 * client reports, can crowd out another's.
 */

export interface OutcomeRow {
  app: number;
  minute: number;
  category: string;
  outcome: string;
  reason: string;
  quantity: number;
}

/** Distinct rows other than accepted held at once, for all apps. */
export const MAX_ROWS = 50_000;
/** Distinct rows other than accepted per app and minute. */
export const MAX_ROWS_PER_APP = 100;

export class Outcomes {
  private accepted = new Map<string, OutcomeRow>();
  private others = new Map<string, OutcomeRow>();
  /** Distinct rows in `others`, per app and minute. */
  private perApp = new Map<string, number>();
  /** Counts that found no room, since the start. */
  overflow = 0;

  add(
    app: number,
    category: string,
    outcome: string,
    reason: string,
    quantity: number,
    now: number,
  ): void {
    if (quantity <= 0) return;
    const minute = Math.floor(now / 60_000) * 60_000;
    const key = `${app}|${minute}|${category}|${outcome}|${reason}`;
    const map = outcome === "accepted" ? this.accepted : this.others;
    const row = map.get(key);
    if (row) {
      row.quantity += quantity;
      return;
    }
    if (map === this.others) {
      const slot = `${app}|${minute}`;
      const used = this.perApp.get(slot) ?? 0;
      if (used >= MAX_ROWS_PER_APP || this.others.size >= MAX_ROWS) {
        this.overflow += quantity;
        return;
      }
      this.perApp.set(slot, used + 1);
    }
    map.set(key, { app, minute, category, outcome, reason, quantity });
  }

  /** The rows of minutes that are over, or all of them, taken out. */
  take(now: number, all = false): OutcomeRow[] {
    const current = Math.floor(now / 60_000) * 60_000;
    const rows: OutcomeRow[] = [];
    for (const map of [this.accepted, this.others])
      for (const [key, row] of map)
        if (all || row.minute < current) {
          rows.push(row);
          map.delete(key);
        }
    for (const slot of this.perApp.keys())
      if (all || Number(slot.split("|")[1]) < current) this.perApp.delete(slot);
    return rows;
  }
}
