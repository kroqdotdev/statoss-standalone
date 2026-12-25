import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { AppMark } from "@/components/app/AppMark";
import { EmptyState } from "@/components/app/EmptyState";
import { PageHeader } from "@/components/app/PageHeader";
import { StateDot, stateWords } from "@/components/app/projects/StateDot";
import { formatCount, pluralize } from "@/lib/format";
import { projectPath } from "@/lib/scope";
import { requireTeam } from "@/lib/session";
import { troubleFirst } from "@/lib/app-areas";
import { shellFor } from "@/lib/shell";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Projects" };

/** Every project of the team: its state, its monitors, its issues to review, what it holds. */
export default async function ProjectsPage() {
  const { team } = await requireTeam();
  // Read once for the request: the frame around this page shows the same.
  const shell = shellFor(team.id);
  // One project is not a list: it opens.
  if (shell.projects.length === 1) redirect(projectPath(shell.projects[0].id));
  // The ones that need someone first; the sidebar keeps them by name.
  const projects = troubleFirst(shell.projects);
  // The sheet's table sets each cell's sides, head and hairline.
  const cell = "align-top";
  const num =
    "font-display text-right text-[17px] leading-tight font-medium tabular-nums";
  return (
    <>
      <PageHeader
        title="All projects"
        sub={
          projects.length > 0
            ? pluralize(projects.length, "project")
            : undefined
        }
        actions={
          projects.length > 0 && (
            <Link href="/app/new" className="btn-primary">
              New project
            </Link>
          )
        }
      />
      {projects.length === 0 ? (
        <EmptyState
          action={
            <Link href="/app/new" className="btn-secondary btn-sm">
              New project
            </Link>
          }
        >
          No projects yet.
        </EmptyState>
      ) : (
        <div className="sheet">
          <table className="sheet-table text-[14.5px]">
            <thead>
              <tr>
                <th scope="col">Project</th>
                <th scope="col" className="hidden sm:table-cell">
                  State
                </th>
                <th scope="col" className="hidden !text-right sm:table-cell">
                  Monitors up
                </th>
                <th scope="col" className="hidden !text-right sm:table-cell">
                  To review
                </th>
                <th scope="col">
                  <span className="sr-only">More</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => {
                const pageIds = new Set(p.pages.map((page) => page.id));
                const monitors = shell.counted.filter((m) =>
                  pageIds.has(m.pageId),
                );
                const up = monitors.filter((m) => m.status === "up").length;
                const words = stateWords(p.state, p.pages.length);
                // What it holds, leaving out what it has none of.
                const held = [
                  ...(p.apps.length > 0
                    ? [pluralize(p.apps.length, "app")]
                    : []),
                  ...(p.pages.length > 0
                    ? [pluralize(p.pages.length, "status page")]
                    : []),
                ];
                const menu: MenuItem[] = [
                  { label: "Open", href: projectPath(p.id) },
                  { label: "Issues", href: projectPath(p.id, "issues") },
                  { label: "Logs", href: projectPath(p.id, "logs") },
                  {
                    label: "Project settings",
                    href: projectPath(p.id, "settings"),
                  },
                ];
                return (
                  <ContextRow
                    key={p.id}
                    as="tr"
                    items={menu}
                    label={`More for ${p.name}`}
                    className="sheet-row"
                  >
                    <td className={`${cell} w-full`}>
                      <div className="flex w-0 min-w-full gap-2.5">
                        <StateDot state={p.state} className="mt-[5px]" />
                        <AppMark mark={p.mark} />
                        <div className="min-w-0">
                          <Link
                            href={projectPath(p.id)}
                            className="font-medium break-words underline-offset-4 hover:underline"
                          >
                            {p.name}
                          </Link>
                          <span className="text-muted block text-[13px]">
                            {/* On a phone the columns beside it are in this line. */}
                            <span className="sm:hidden">
                              {[
                                words,
                                ...(monitors.length > 0
                                  ? [
                                      `${formatCount(up)} of ${pluralize(monitors.length, "monitor")} up`,
                                    ]
                                  : []),
                                ...(p.review > 0
                                  ? [`${formatCount(p.review)} to review`]
                                  : []),
                              ].join(", ")}
                              {held.length > 0 ? ". " : ""}
                            </span>
                            {held.join(", ")}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td
                      className={`${cell} hidden whitespace-nowrap sm:table-cell`}
                    >
                      {words}
                    </td>
                    <td
                      className={`${cell} ${num} hidden whitespace-nowrap sm:table-cell`}
                    >
                      {monitors.length > 0 &&
                        `${formatCount(up)} of ${formatCount(monitors.length)}`}
                    </td>
                    <td
                      className={`${cell} ${num} hidden sm:table-cell ${p.review === 0 ? "text-muted" : ""}`}
                    >
                      {p.review > 0 ? (
                        <Link
                          href={`${projectPath(p.id, "issues")}?tab=review`}
                          className="underline-offset-4 hover:underline"
                        >
                          {formatCount(p.review)}
                        </Link>
                      ) : (
                        0
                      )}
                    </td>
                    <td className="w-10 !py-2 !pr-2 text-right align-top lg:!pr-3">
                      <RowMenuButton />
                    </td>
                  </ContextRow>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {projects.length > 0 && (
        <p className="mt-6 text-[14.5px]">
          <Link href="/app/apps" className="link">
            All apps
          </Link>
        </p>
      )}
    </>
  );
}
