import Link from "next/link";
import { removeSourceFromMenu } from "@/app/app/[pageId]/alerts/actions";
import { LocalTime } from "@/components/LocalTime";
import type { SourceKind } from "@/db/schema";
import type { RowProject } from "@/lib/on-call-views";
import { ScopeTag } from "./AppMark";
import { EmptyState } from "./EmptyState";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";

export interface SourceListRow {
  id: string;
  pageId: string;
  pageName: string;
  /** The page's project, where the list holds several projects' sources. */
  project?: RowProject | null;
  name: string;
  kind: SourceKind;
  /** The source's own page, or the rule's for a rule's source. */
  href: string;
  lastEventAt: number | null;
  ownRouting: boolean;
}

const KIND_NAMES: Record<SourceKind, string> = {
  key: "Key",
  issues: "Issue alert rule",
  logs: "Log alert rule",
};

function sourceMenu(row: SourceListRow, manager: boolean): MenuItem[] {
  const fields = { pageId: row.pageId, sourceId: row.id };
  return [
    { label: row.kind === "key" ? "Open" : "Open the rule", href: row.href },
    {
      label: "Its alerts",
      href: `/app/on-call?page=${encodeURIComponent(row.pageId)}`,
    },
    ...(row.kind === "key" && manager
      ? [
          { separator: true } as const,
          {
            label: "Remove",
            action: removeSourceFromMenu,
            fields,
            confirm: "Its key stops working and its open alerts are resolved.",
            danger: true,
          },
        ]
      : []),
  ];
}

/**
 * Sources as rows: the name, whose it is where several projects' sources
 * are listed, what kind it is and on which page, when it last sent
 * anything; the key's actions in the row's menu. A list on a sheet.
 */
export function SourceList({
  rows,
  now,
  manager,
  empty,
  showPage = false,
}: {
  rows: SourceListRow[];
  now: number;
  /** Owners and admins remove keys; rotating one is on the source's page. */
  manager: boolean;
  empty: string;
  /** The list spans pages: each row names its page. */
  showPage?: boolean;
}) {
  if (rows.length === 0) return <EmptyState>{empty}</EmptyState>;
  return (
    <ul className="sheet sheet-list">
      {rows.map((row) => (
        <ContextRow
          key={row.id}
          as="li"
          items={sourceMenu(row, manager)}
          label={`More for ${row.name}`}
          className="sheet-row flex items-start gap-3 px-4 py-3 lg:px-5"
        >
          <div className="min-w-0 flex-1">
            <Link
              href={row.href}
              className="text-[15px] font-medium break-words underline-offset-4 hover:underline"
            >
              {row.name}
            </Link>
            <p className="text-muted mt-0.5 text-[13.5px] leading-snug">
              {row.project && (
                <>
                  <ScopeTag
                    mark={row.project.mark}
                    project={row.project.name}
                    size="sm"
                    className="text-ink"
                  />{" "}
                </>
              )}
              {KIND_NAMES[row.kind]}
              {/* A project of the page's name has just said it. */}
              {showPage && row.project?.name !== row.pageName
                ? ` on ${row.pageName}`
                : ""}
              .{" "}
              {row.lastEventAt === null ? (
                "Nothing received yet."
              ) : (
                <>
                  Last event{" "}
                  <LocalTime ts={row.lastEventAt} style="when" now={now} />.
                </>
              )}
              {row.ownRouting ? " Its own destinations." : ""}
            </p>
          </div>
          <RowMenuButton />
        </ContextRow>
      ))}
    </ul>
  );
}
