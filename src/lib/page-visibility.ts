import { eq } from "drizzle-orm";
import { statusPage } from "@/db/schema";

/**
 * Whether a status_page row is a status page anyone sees. A project's
 * on-call page (src/lib/on-call-page.ts) is a row marked internal: it holds
 * on-call's sources, alerts and settings and is never served, listed or
 * counted as a status page. Every reader that lists, counts, serves or
 * opens pages as status pages puts `visiblePage` in its where; on-call's
 * own readers (sources, alerts, escalation, destinations) leave it out.
 */
export const visiblePage = eq(statusPage.internal, false);

/** The same rule for a row already read. */
export function isVisiblePage(page: { internal: boolean }): boolean {
  return !page.internal;
}
