import {
  and,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { Db } from "@/db";
import {
  alert as alertTable,
  alertSource,
  statusPage,
  type Alert,
} from "@/db/schema";
import {
  alertDestinations,
  type PagingDeps,
  sendAndRecord,
} from "./alert-paging";
import {
  FLOOD_PER_HOUR,
  RULE_PER_HOUR,
  type AlertDestination,
  type AlertEvent,
} from "./alerts";
import { env } from "./env";
import { levelPeople, policyFor, policyLevels } from "./escalation";
import { alertPageLink } from "./on-call-place";
import { personDestination, rulesOrDefault } from "./people";

/**
 * A flood of alerts from senders: past FLOOD_PER_HOUR new alerts in an
 * hour, a team's further warnings and infos are held, and go out together
 * every SUMMARY_EVERY_MS per source, to where the source's alerts go and
 * the people its policy pages first. Critical alerts and errors from
 * senders are never held: they page and escalate one by one.
 *
 * Alerts made by our own rules (issue alert rules, log alert rules) are
 * bounded apart. A rule's alerts are mostly errors and criticals, which the
 * team's count never holds, and a new app's first pull can open hundreds at
 * once. So a rule pages at most RULE_PER_HOUR alerts an hour one by one, of
 * any severity, and the rest of that hour go out in the rule's summary,
 * every SUMMARY_EVERY_MS, to where the rule's alerts go. Twenty leaves the
 * first minutes of a real incident one by one, when each issue is worth a
 * look, and stops a 200-group pull from sending 200 emails. The unit is the
 * rule because the rule is the source: it holds where its alerts go and who
 * is paged, so its summary goes there. A rule's alerts also count in the
 * team's hour, so they hold a team's warnings and infos like any other's.
 * The most a team can get one by one from rules is RULE_PER_HOUR an hour
 * for each of its rules.
 *
 * Nothing is dropped: every alert is still recorded, listed and can be
 * acknowledged. A page's own monitors are never held.
 */

export { FLOOD_PER_HOUR, RULE_PER_HOUR };
export const SUMMARY_EVERY_MS = 15 * 60_000;
const HOUR_MS = 60 * 60_000;

/** The ways in that mean a rule of ours made the alert, not a sender. */
const RULE_VIAS: ReadonlySet<string> = new Set(["issue", "log"]);

/** How many alerts from sources and rules a team's pages opened since `since`. */
function opened(db: Db, teamId: string, since: number): number {
  return (
    db
      .select({ n: count() })
      .from(alertTable)
      .innerJoin(statusPage, eq(statusPage.id, alertTable.pageId))
      .where(
        and(
          eq(statusPage.userId, teamId),
          isNotNull(alertTable.sourceId),
          gt(alertTable.createdAt, since),
        ),
      )
      .get()?.n ?? 0
  );
}

/**
 * How many alerts of the same source (a rule) went out one by one since
 * `since`, not counting `a`: those not held, not in a group and not
 * waiting for a maintenance window, that opened since (an alert pages as it
 * opens) or first went out since (notifiedAt, for one a maintenance window
 * let go that had opened before the hour). A repeat, or an acknowledgement
 * put back, moves notifiedAt as well, so it is read only for an alert that
 * never repeated: an old alert that keeps repeating is not a new page. Read
 * through the page's indexes on creation time and on notifiedAt.
 */
function pagedBySource(db: Db, a: Alert, since: number): number {
  return (
    db
      .select({ n: count() })
      .from(alertTable)
      .where(
        and(
          eq(alertTable.pageId, a.pageId),
          or(
            gt(alertTable.createdAt, since),
            and(gt(alertTable.notifiedAt, since), eq(alertTable.repeats, 0)),
          ),
          eq(alertTable.scope, a.scope),
          ne(alertTable.id, a.id),
          eq(alertTable.held, false),
          isNull(alertTable.groupedInto),
          isNull(alertTable.heldByMaintenance),
        ),
      )
      .get()?.n ?? 0
  );
}

/**
 * Holds a new alert from a source or a rule that would be one too many for
 * the hour. A warning or info is held when its team has opened more than
 * FLOOD_PER_HOUR alerts in the last hour, counting `more` paged besides
 * (alerts let go together at the end of a maintenance window). An alert a
 * rule made, of any severity, is also held when the rule has already paged
 * RULE_PER_HOUR in the last hour, whenever those opened: the count is of
 * what went out in the hour, as an alert let go at the end of a maintenance
 * window did. True when held: it is then left to the next summary instead
 * of going out on its own.
 */
export function holdIfFlooding(
  db: Db,
  a: Alert,
  now: number,
  more = 0,
): boolean {
  if (!a.sourceId) return false;
  const byRule = RULE_VIAS.has(a.via);
  const loud = a.severity === "critical" || a.severity === "error";
  // A sender's critical or error always pages; a rule's is bounded by its rule.
  if (loud && !byRule) return false;
  const team = db
    .select({ userId: statusPage.userId })
    .from(statusPage)
    .where(eq(statusPage.id, a.pageId))
    .get();
  if (!team) return false;
  const since = now - HOUR_MS;
  const ruleFull = byRule && pagedBySource(db, a, since) >= RULE_PER_HOUR;
  const teamFull =
    !loud && opened(db, team.userId, since) + more > FLOOD_PER_HOUR;
  if (!ruleFull && !teamFull) return false;
  db.update(alertTable)
    .set({ held: true })
    .where(eq(alertTable.id, a.id))
    .run();
  return true;
}

/** Where a summary goes: the source's destinations, and its policy's first level. */
function summaryRecipients(
  db: Db,
  first: Alert,
  now: number,
): {
  destinations: AlertDestination[];
  people: Array<{ userId: string; method: string }>;
} {
  // PagerDuty and Opsgenie would open an incident nothing ever closes.
  const destinations: AlertDestination[] = (
    alertDestinations(db, first) ?? []
  ).filter((d) => d.kind !== "pagerduty" && d.kind !== "opsgenie");
  const people: Array<{ userId: string; method: string }> = [];
  const policy = policyFor(db, first);
  const levels = policy ? policyLevels(db, policy.id) : [];
  if (policy && levels.length > 0)
    for (const userId of levelPeople(
      db,
      policy.teamId,
      levels[0].targets,
      now,
    )) {
      const method = rulesOrDefault(db, userId)[0]?.method;
      const d = method ? personDestination(db, userId, method) : undefined;
      // Someone whose address the summary goes to already is left out.
      if (
        !method ||
        !d ||
        destinations.some(
          (x) =>
            x.id === d.id ||
            (x.kind === "email" &&
              d.kind === "email" &&
              x.to.toLowerCase() === d.to.toLowerCase()),
        )
      )
        continue;
      destinations.push(d);
      people.push({ userId, method });
    }
  return { destinations, people };
}

/**
 * Sends the summaries that are due: per source, or per rule, with held
 * alerts not yet summed up, when its last summary went SUMMARY_EVERY_MS ago
 * or more.
 * Alerts dealt with before then are counted as summed up and not listed.
 */
export async function sendSummaries(
  db: Db,
  now: number,
  deps?: PagingDeps,
): Promise<number> {
  const held = db
    .select()
    .from(alertTable)
    // Written out so the partial index alert_held_idx is used.
    .where(sql`${alertTable.held} = 1 AND ${alertTable.summarizedAt} IS NULL`)
    .all();
  const byScope = new Map<string, Alert[]>();
  for (const a of held)
    byScope.set(a.scope, [...(byScope.get(a.scope) ?? []), a]);
  let sent = 0;
  for (const [scope, alerts] of byScope) {
    const last =
      db
        .select({ at: sql<number | null>`max(${alertTable.summarizedAt})` })
        .from(alertTable)
        .where(
          and(eq(alertTable.scope, scope), isNotNull(alertTable.summarizedAt)),
        )
        .get()?.at ?? 0;
    if (now - last < SUMMARY_EVERY_MS) continue;
    const page = db
      .select()
      .from(statusPage)
      .where(eq(statusPage.id, alerts[0].pageId))
      .get();
    db.update(alertTable)
      .set({ summarizedAt: now })
      .where(
        inArray(
          alertTable.id,
          alerts.map((a) => a.id),
        ),
      )
      .run();
    const open = alerts
      .filter((a) => a.status === "triggered")
      .sort((a, b) => a.number - b.number);
    if (!page || open.length === 0) continue;
    const { destinations, people } = summaryRecipients(db, open[0], now);
    if (destinations.length === 0) continue;
    // A rule's summary names the rule, which says which app.
    const rule = RULE_VIAS.has(open[0].via)
      ? (db
          .select({ name: alertSource.name })
          .from(alertSource)
          .where(eq(alertSource.id, open[0].sourceId ?? ""))
          .get()?.name ?? "an alert rule")
      : undefined;
    const event: AlertEvent = {
      kind: "alert-summary",
      page: page.name,
      monitor: `summary-${now}`,
      url: "",
      ...alertPageLink(page),
      dashboardUrl: `${env.appUrl.replace(/\/$/, "")}/app/${page.id}/alerts`,
      digest: {
        count: open.length,
        items: open.map((a) => `#${a.number} ${a.summary}`),
        alertId: open[0].id,
        ...(rule ? { rule } : {}),
      },
      people,
      now,
    };
    await sendAndRecord(db, page.id, destinations, event, deps, now).catch(
      (err: unknown) => console.error("[alerts] summary failed", err),
    );
    sent++;
  }
  return sent;
}
