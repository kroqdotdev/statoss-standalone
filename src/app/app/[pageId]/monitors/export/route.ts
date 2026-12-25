import { and, asc, eq } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { monitor, statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { getSession, sessionTeam } from "@/lib/session";

export const dynamic = "force-dynamic";

/** The columns, in the order the file has them. The import reads the first five back. */
const COLUMNS = [
  "name",
  "type",
  "url",
  "port",
  "keyword",
  "keyword_mode",
  "expect_status",
  "method",
  "headers",
  "body",
  "dns_type",
  "dns_expect",
  "warn_days",
  "slow_threshold_ms",
  "group",
  "heartbeat_period_seconds",
  "heartbeat_grace_seconds",
] as const;

function cell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * A page's monitors as CSV, for keeping a copy or moving to another tool.
 * The same file pastes back into the import screen here, and the first
 * columns are the ones other services' importers look for. Heartbeat
 * tokens stay out: a new heartbeat gets a new one.
 */
export async function GET(
  _request: Request,
  props: { params: Promise<{ pageId: string }> },
): Promise<Response> {
  const session = await getSession();
  if (!session) return new Response("Sign in first", { status: 401 });
  const team = sessionTeam(session);
  const { pageId } = await props.params;
  const db = getDrizzle();
  const page = db
    .select({ id: statusPage.id, slug: statusPage.slug })
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        visiblePage,
      ),
    )
    .get();
  if (!page) return new Response("Not found", { status: 404 });
  const rows = db
    .select()
    .from(monitor)
    .where(eq(monitor.pageId, page.id))
    .orderBy(asc(monitor.position), asc(monitor.createdAt))
    .all();
  const lines = [
    COLUMNS.join(","),
    ...rows.map((m) =>
      [
        m.name,
        m.type,
        m.url,
        m.port,
        m.keyword,
        m.keyword ? m.keywordMode : null,
        m.expectStatus,
        m.type === "http" ? m.method : null,
        m.headers,
        m.body,
        m.dnsType,
        m.dnsExpect,
        m.warnDays,
        m.slowThresholdMs,
        m.groupName,
        m.heartbeatPeriodSeconds,
        m.heartbeatGraceSeconds,
      ]
        .map(cell)
        .join(","),
    ),
  ];
  return new Response(lines.join("\r\n") + "\r\n", {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${page.slug}-monitors.csv"`,
      "cache-control": "no-store",
    },
  });
}
