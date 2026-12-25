import { count, eq } from "drizzle-orm";
import type { Db } from "@/db";
import { alertSource, issueAlertRule, logAlertRule } from "@/db/schema";

/**
 * The issue and log alert rules that send to a status page. They go with
 * the page when it is deleted: each rule's source belongs to the page.
 */
export function pageAlertRuleCount(db: Db, pageId: string): number {
  const issues = db
    .select({ n: count() })
    .from(issueAlertRule)
    .innerJoin(alertSource, eq(alertSource.id, issueAlertRule.sourceId))
    .where(eq(alertSource.pageId, pageId))
    .get();
  const logs = db
    .select({ n: count() })
    .from(logAlertRule)
    .innerJoin(alertSource, eq(alertSource.id, logAlertRule.sourceId))
    .where(eq(alertSource.pageId, pageId))
    .get();
  return (issues?.n ?? 0) + (logs?.n ?? 0);
}
