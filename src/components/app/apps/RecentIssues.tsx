import Link from "next/link";
import { and, count, desc, eq } from "drizzle-orm";
import { LevelMark } from "@/components/app/LevelMark";
import { ContextRow, RowMenuButton } from "@/components/app/Menu";
import { SheetSection } from "@/components/app/Sheet";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { issue, type App } from "@/db/schema";
import { levelOf } from "@/lib/app-schema";
import { formatCount, pluralize } from "@/lib/format";
import { shortId } from "@/lib/issues";
import { colorValue } from "@/lib/schema-colors";
import { projectPath } from "@/lib/scope";

/** Issues listed. */
const SHOWN = 5;

/**
 * An app's open issues on a sheet, the ones seen last first, and beside
 * the heading where all of them are: the issues of its project, narrowed
 * to the app.
 */
export function RecentIssues({
  app,
  now,
  className = "",
}: {
  app: App;
  now: number;
  className?: string;
}) {
  const db = getDrizzle();
  const open = and(eq(issue.appId, app.id), eq(issue.status, "unresolved"));
  const recent = db
    .select()
    .from(issue)
    .where(open)
    .orderBy(desc(issue.lastSeen))
    .limit(SHOWN)
    .all();
  const openIssues =
    db.select({ n: count() }).from(issue).where(open).get()?.n ?? 0;
  return (
    <SheetSection
      title="Recent issues"
      className={`min-w-0 ${className}`}
      action={
        openIssues > 0 && (
          <Link
            href={
              app.projectId
                ? `${projectPath(app.projectId, "issues")}?apps=${app.id}`
                : `/app/issues?apps=${app.id}`
            }
            className="link break-words"
          >
            {openIssues === 1 ? "" : "All "}
            {pluralize(openIssues, "open issue")} of {app.name}
          </Link>
        )
      }
    >
      {recent.length === 0 ? (
        <p className="px-4 py-3 text-[14.5px] lg:px-5">No open issues.</p>
      ) : (
        <ul className="sheet-list">
          {recent.map((i) => {
            const l = levelOf(db, app.id, i.level);
            const id = shortId(app.slug, i.num);
            return (
              <ContextRow
                key={i.id}
                as="li"
                label={id}
                items={[
                  { label: "Open the issue", href: `/app/issues/${i.id}` },
                ]}
                className="data-[menu-open=true]:bg-surface-hover flex gap-3 px-4 py-3 lg:px-5"
              >
                <span className="mt-[5px] flex size-2.5 shrink-0 items-center justify-center">
                  <LevelMark
                    like={l.like}
                    color={colorValue(l.color)}
                    label={l.label}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/app/issues/${i.id}`}
                    className="text-[15px] font-medium break-words hover:underline"
                  >
                    {i.title}
                  </Link>
                  <p className="text-muted mt-0.5 text-[13.5px] leading-snug break-words">
                    <code className="text-ink font-mono text-[12.5px]">
                      {id}
                    </code>
                    {i.culprit && (
                      <>
                        {" "}
                        <code className="font-mono text-[12.5px]">
                          {i.culprit}
                        </code>
                      </>
                    )}
                    .{" "}
                    {i.substatus === "new"
                      ? "New, "
                      : i.substatus === "regressed"
                        ? "Came back, "
                        : ""}
                    last <LocalTime ts={i.lastSeen} style="when" now={now} />.
                  </p>
                </div>
                <div className="flex shrink-0 items-start gap-1">
                  <div className="text-right">
                    <div className="font-display text-[1.35rem] leading-none font-medium tabular-nums">
                      {formatCount(i.timesSeen)}
                    </div>
                    <div className="text-muted mt-1 text-[12px]">
                      {i.timesSeen === 1 ? "event" : "events"}
                    </div>
                  </div>
                  <RowMenuButton />
                </div>
              </ContextRow>
            );
          })}
        </ul>
      )}
    </SheetSection>
  );
}
