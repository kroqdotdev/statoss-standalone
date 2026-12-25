import { serverLimits } from "./server-limits";
import { eq, inArray } from "drizzle-orm";
import type { Db } from "@/db";
import { monitor, statusPage, user } from "@/db/schema";
import { pageDestinations, tickedByPage } from "./alert-destinations";
import type { AlertDestination, AlertEvent } from "./alerts";
import { env } from "./env";
import { activePageIds } from "./limits";
import { pageUrl } from "./pages";
import type { VendorChange } from "./vendors";

/**
 * Where a vendor's change is told: the channels a person reads. A pager
 * or a webhook is for the owner's own outages, not a vendor's page.
 */
const TOLD: ReadonlySet<AlertDestination["kind"]> = new Set([
  "email",
  "slack",
  "discord",
  "teams",
  "telegram",
  "pushover",
  "ntfy",
]);

/**
 * The alerts for components that moved with their vendor, each with where
 * it goes: the page's destinations but pagers and webhooks, on pages the
 * page limit keeps active with alerts on.
 */
export function vendorAlerts(
  db: Db,
  changes: VendorChange[],
  now: number,
): Array<{
  pageId: string;
  destinations: AlertDestination[];
  event: AlertEvent;
}> {
  if (changes.length === 0) return [];
  const rows = new Map(
    db
      .select({ monitor, page: statusPage, ownerEmail: user.email })
      .from(monitor)
      .innerJoin(statusPage, eq(statusPage.id, monitor.pageId))
      .innerJoin(user, eq(user.id, statusPage.userId))
      .where(
        inArray(
          monitor.id,
          changes.map((c) => c.monitorId),
        ),
      )
      .all()
      .map((r) => [r.monitor.id, r]),
  );
  const pageIds = [...new Set([...rows.values()].map((r) => r.page.id))];
  const ticked = tickedByPage(db, pageIds);
  const active = new Map<string, Set<string>>();
  const app = env.appUrl.replace(/\/$/, "");
  const out: ReturnType<typeof vendorAlerts> = [];
  for (const change of changes) {
    const found = rows.get(change.monitorId);
    if (!found) continue;
    const { page, ownerEmail } = found;
    const limits = serverLimits();
    let ids = active.get(page.userId);
    if (!ids) {
      ids = activePageIds(db, page.userId, limits);
      active.set(page.userId, ids);
    }
    if (!ids.has(page.id)) continue;
    const destinations = (
      pageDestinations(page, ownerEmail, ticked.get(page.id) ?? []) ?? []
    ).filter((d) => TOLD.has(d.kind));
    if (destinations.length === 0) continue;
    out.push({
      pageId: page.id,
      destinations,
      event: {
        kind: "vendor-changed",
        page: page.name,
        monitor: found.monitor.name,
        url: change.view.url,
        pageUrl: pageUrl(page),
        dashboardUrl: `${app}/app/${page.id}/monitors`,
        monitorId: change.monitorId,
        downSince: change.since,
        vendor: {
          name: change.view.name,
          part: change.view.component,
          state: change.state,
          incidents: change.view.incidents.slice(0, 3),
        },
        now,
      },
    });
  }
  return out;
}
