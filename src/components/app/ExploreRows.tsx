"use client";

import Link from "next/link";
import { LevelMark } from "@/components/app/LevelMark";
import { LocalTime } from "@/components/LocalTime";
import type { AppMarkData } from "@/lib/app-mark";
import { AppTag, ScopeTag } from "./AppMark";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";

/** One event as Explore lists it, with where it opens. */
export interface EventRow {
  id: string;
  at: number;
  title: string;
  culprit: string;
  /**
   * Whose it is: the app and its mark inside a project; with every
   * project, the project, its mark, and the app. Null for an app not known.
   */
  owner: { mark: AppMarkData; app: string; project: string | null } | null;
  level: { like: string; color: string; label: string };
  category: { label: string; color: string } | null;
  environment: string;
  release: string;
  /** The issue it belongs to, when one is known. */
  issueId: string | null;
}

function menuOf(r: EventRow): MenuItem[] {
  return [
    ...(r.issueId
      ? [
          {
            label: "Open the event",
            href: `/app/issues/${r.issueId}?event=${encodeURIComponent(r.id)}`,
          },
          { label: "Open the issue", href: `/app/issues/${r.issueId}` },
          { separator: true } as const,
        ]
      : []),
    {
      label: "Copy the event id",
      onSelect: () => {
        navigator.clipboard?.writeText(r.id).catch(() => {});
      },
    },
    {
      label: "Copy the title",
      onSelect: () => {
        navigator.clipboard?.writeText(r.title).catch(() => {});
      },
    },
  ];
}

/**
 * Events as a table on a sheet: the level's mark and the title on one
 * line that is cut short, whose it is, where it ran and when, each row
 * with its menu. Whose it is and where it ran sit under the title while
 * the screen has no room for their columns.
 */
export function EventRows({ rows, now }: { rows: EventRow[]; now: number }) {
  // With every project the rows say their project first.
  const byProject = rows.some((r) => r.owner?.project);
  const anyOwner = rows.some((r) => r.owner);
  const anyEnvironment = rows.some((r) => r.environment);
  const anyRelease = rows.some((r) => r.release);
  return (
    <div className="sheet">
      <table aria-label="Events" className="sheet-table table-fixed">
        <thead>
          <tr>
            <th scope="col">Event</th>
            {anyOwner && (
              <th
                scope="col"
                className={`hidden md:table-cell ${byProject ? "w-44 xl:w-64" : "w-44"}`}
              >
                {byProject ? "Project" : "App"}
              </th>
            )}
            {anyEnvironment && (
              <th scope="col" className="hidden w-28 xl:table-cell">
                Environment
              </th>
            )}
            {anyRelease && (
              <th scope="col" className="hidden w-28 xl:table-cell">
                Release
              </th>
            )}
            <th scope="col" className="w-28 text-right!">
              Time
            </th>
            <th scope="col" className="w-10 pointer-coarse:w-12">
              <span className="sr-only">More</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const owner =
              r.owner &&
              (r.owner.project ? (
                <ScopeTag
                  mark={r.owner.mark}
                  project={r.owner.project}
                  app={r.owner.app}
                  size="sm"
                  className="text-ink font-medium"
                />
              ) : (
                <AppTag
                  mark={r.owner.mark}
                  name={r.owner.app}
                  size="sm"
                  className="text-ink font-medium"
                />
              ));
            const inner = (
              <>
                <LevelMark
                  like={r.level.like}
                  color={r.level.color}
                  label={r.level.label}
                  className="mt-[5px] size-2.5"
                />
                <span className="min-w-0 flex-1">
                  {/* One line: the title keeps its width, and what follows
                      it is cut short first. */}
                  <span className="flex min-w-0 items-center gap-2.5 leading-5 whitespace-nowrap">
                    <span className="max-w-full shrink-0 truncate text-[14.5px] font-medium">
                      {r.title}
                    </span>
                    {(r.category || r.culprit) && (
                      <span className="text-muted flex min-w-0 items-center gap-2.5 overflow-hidden text-[12.5px] max-sm:hidden">
                        {r.category && (
                          <span className="flex max-w-full shrink-0 items-center gap-1">
                            <span
                              aria-hidden="true"
                              style={{ background: r.category.color }}
                              className="inline-block size-1.5 shrink-0 rounded-full"
                            />
                            <span className="truncate">{r.category.label}</span>
                          </span>
                        )}
                        {r.culprit && (
                          <span className="min-w-0 truncate">{r.culprit}</span>
                        )}
                      </span>
                    )}
                  </span>
                  {/* Under the title while the columns for them are away:
                      whose it is on a phone, where it ran below xl. */}
                  {(owner || r.environment || r.release) && (
                    <span
                      className={`text-muted mt-0.5 flex min-w-0 items-center gap-x-2.5 text-[12.5px] whitespace-nowrap ${
                        r.environment || r.release ? "xl:hidden" : "md:hidden"
                      }`}
                    >
                      {owner && (
                        <span className="flex min-w-0 shrink-[20] md:hidden">
                          {owner}
                        </span>
                      )}
                      {r.environment && (
                        <span className="min-w-0 truncate">
                          {r.environment}
                        </span>
                      )}
                      {r.release && (
                        <span className="min-w-0 shrink-[400] truncate font-mono">
                          {r.release}
                        </span>
                      )}
                    </span>
                  )}
                </span>
              </>
            );
            return (
              <ContextRow
                key={r.id}
                as="tr"
                items={menuOf(r)}
                label={`More for ${r.title}`}
                className="sheet-row align-middle"
              >
                <td className="min-w-0">
                  {r.issueId ? (
                    <Link
                      href={`/app/issues/${r.issueId}?event=${encodeURIComponent(r.id)}`}
                      className="flex min-w-0 items-start gap-2.5"
                    >
                      {inner}
                    </Link>
                  ) : (
                    <div className="flex min-w-0 items-start gap-2.5">
                      {inner}
                    </div>
                  )}
                </td>
                {anyOwner && (
                  <td className="text-muted hidden text-[12.5px] md:table-cell">
                    {owner}
                  </td>
                )}
                {anyEnvironment && (
                  <td className="text-muted hidden truncate text-[12.5px] xl:table-cell">
                    {r.environment}
                  </td>
                )}
                {anyRelease && (
                  <td className="text-muted hidden truncate font-mono text-[12.5px] xl:table-cell">
                    {r.release}
                  </td>
                )}
                <td className="text-muted text-right text-[12.5px] whitespace-nowrap tabular-nums">
                  <LocalTime ts={r.at} style="when" now={now} />
                </td>
                <td className="py-0! pr-2! pl-0! text-right pointer-coarse:pr-1!">
                  <RowMenuButton />
                </td>
              </ContextRow>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
