import type { ReactNode } from "react";
import Link from "next/link";
import { eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { PageHeader } from "@/components/app/PageHeader";
import { unacknowledgedCount } from "@/lib/alert-records";
import { ON_CALL_ITEMS } from "@/lib/app-nav";

/** The team's pages, oldest first, as On-call's lists and filters take them. */
export function teamPages(teamId: string): Array<{ id: string; name: string }> {
  return getDrizzle()
    .select({ id: statusPage.id, name: statusPage.name })
    .from(statusPage)
    .where(eq(statusPage.userId, teamId))
    .orderBy(statusPage.createdAt)
    .all();
}

/** Imports come from PagerDuty or Opsgenie, once: a button where the lists start. */
export function ImportButton() {
  return (
    <Link href="/app/on-call/import" className="btn-secondary btn-sm">
      Import
    </Link>
  );
}

/**
 * The area's header on each of its list pages: On-call, its tabs with the
 * alerts nobody has acknowledged counted, and the page's actions. Detail
 * pages draw their own header with a trail back here.
 */
export function OnCallHeader({
  teamId,
  actions,
}: {
  teamId: string;
  actions?: ReactNode;
}) {
  const ids = teamPages(teamId).map((p) => p.id);
  const waiting = unacknowledgedCount(getDrizzle(), ids);
  return (
    <PageHeader
      title="On-call"
      actions={actions}
      tabsLabel="On-call sections"
      tabs={ON_CALL_ITEMS.map((item) => ({
        href: item.href,
        label: item.label,
        ...(item.label === "Alerts" ? { count: waiting } : {}),
      }))}
    />
  );
}
