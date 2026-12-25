import { serverLimits } from "@/lib/server-limits";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AppMark } from "@/components/app/AppMark";
import { EmptyState } from "@/components/app/EmptyState";
import { MenuButton } from "@/components/app/Menu";
import { PageHeader } from "@/components/app/PageHeader";
import { getDrizzle } from "@/db";
import { formatCount, pluralize } from "@/lib/format";
import { activeMonitorsByUser } from "@/lib/limits";
import { pageUrl } from "@/lib/pages";
import { markerOf, projectPages, teamProjects } from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { requireTeam } from "@/lib/session";
import { shellFor, type ShellPage } from "@/lib/shell";
import { confirmedSubscriberCount } from "@/lib/subscribers";
import { PageIncidents } from "./PageIncidents";
import { PageList } from "./PageList";
import { PageMonitors } from "./PageMonitors";
import { StateDot, stateWords } from "./StateDot";

/**
 * A project's Monitors, Incidents or Status page. These live on a status
 * page: with one page this goes straight to that page's own screen; with
 * several it draws each page's monitors or incidents as the page's own
 * tabs do, under the page's name, or the pages themselves as rows; with
 * none it offers to add one. Each page's name is a heading on the paper,
 * its list a sheet under it, across the content frame's width. The
 * project is looked up within the session's team.
 */
export async function ProjectPages({
  projectId,
  title,
  tab,
}: {
  projectId: string;
  /** "Monitors", "Incidents", "Status page". */
  title: string;
  /** What follows /app/<pageId>: "/monitors", "/incidents", or nothing. */
  tab: "" | "/monitors" | "/incidents";
}) {
  const { team } = await requireTeam();
  const db = getDrizzle();
  const all = teamProjects(db, team.id);
  const project = all.find((p) => p.id === projectId);
  if (!project) notFound();
  const shell = shellFor(team.id);
  const shown = shell.projects.find((p) => p.id === project.id)?.pages ?? [];
  if (shown.length === 1) redirect(`/app/${shown[0].id}${tab}`);
  const now = shell.now;
  const limits = serverLimits();
  // The pages' own rows, of this team's, in the sidebar's order.
  const rows = new Map(
    projectPages(db, project.id)
      .filter((p) => p.userId === team.id)
      .map((p) => [p.id, p]),
  );
  const pages = shown.flatMap((p) => {
    const row = rows.get(p.id);
    return row ? [{ ...p, row }] : [];
  });
  /** A page's checked monitors, and how many of them are up. */
  const counts = (p: ShellPage) => {
    const monitors = shell.counted.filter((m) => m.pageId === p.id);
    return {
      monitors: monitors.length,
      up: monitors.filter((m) => m.status === "up").length,
    };
  };
  /** "Down, 3 of 5 monitors up". */
  const words = (p: ShellPage) => {
    const { monitors, up } = counts(p);
    return `${stateWords(p.state)}${
      monitors > 0
        ? `, ${formatCount(up)} of ${pluralize(monitors, "monitor")} up`
        : ""
    }`;
  };
  const post = pages.map((p) => ({
    label: p.name,
    href: `/app/${p.id}/incidents#open-incident`,
  }));

  let body: ReactNode;
  if (pages.length === 0)
    body = (
      <EmptyState
        action={
          <Link
            href={`/app/new?project=${project.id}`}
            className="btn-secondary btn-sm"
          >
            Add a status page
          </Link>
        }
      >
        No status page.
      </EmptyState>
    );
  else if (tab === "")
    body = (
      <PageList
        pages={pages.map((p) => ({
          id: p.id,
          name: p.name,
          state: p.state,
          url: pageUrl(p.row),
          ...counts(p),
          subscribers: confirmedSubscriberCount(db, p.id),
        }))}
      />
    );
  else {
    // Read once for every page: which monitors the limits leave checked.
    const active =
      tab === "/monitors"
        ? activeMonitorsByUser(db, team.id, limits)
        : new Map<string, Set<string>>();
    body = (
      <div className="space-y-10">
        {pages.map((p) => (
          <section key={p.id} aria-labelledby={`page-${p.id}`}>
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
                <h2
                  id={`page-${p.id}`}
                  className="display-sm flex min-w-0 items-center gap-2.5 text-[1.25rem]"
                >
                  <StateDot state={p.state} />
                  <Link
                    href={`/app/${p.id}${tab}`}
                    className="min-w-0 break-words underline-offset-4 hover:underline"
                  >
                    {p.name}
                  </Link>
                </h2>
                <p className="text-muted text-[13.5px]">{words(p)}</p>
              </div>
              <Link
                href={
                  tab === "/monitors"
                    ? `/app/${p.id}/monitors?add=1#add`
                    : `/app/${p.id}/incidents#open-incident`
                }
                className="link text-[14px]"
              >
                {tab === "/monitors" ? "Add a monitor" : "Post an incident"}
              </Link>
            </div>
            {tab === "/monitors" ? (
              <div className="sheet @container">
                <PageMonitors
                  page={p.row}
                  limits={limits}
                  active={active.get(p.id)}
                  now={now}
                />
              </div>
            ) : (
              <div className="sheet">
                <PageIncidents pageId={p.id} now={now} />
              </div>
            )}
          </section>
        ))}
      </div>
    );
  }

  return (
    <>
      <PageHeader
        crumbs={[{ href: projectPath(project.id), label: project.name }]}
        title={
          <span className="flex items-center gap-3">
            <AppMark mark={markerOf(all).ofProject(project)} size="xl" />
            {title}
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {tab === "" && (
              <Link
                href={`/app/new?project=${project.id}`}
                className="btn-secondary"
              >
                Add a status page
              </Link>
            )}
            {post.length > 0 && (
              <MenuButton
                items={post}
                label="Post an incident on"
                className="btn-secondary"
              >
                Post an incident
              </MenuButton>
            )}
          </div>
        }
      />
      {body}
    </>
  );
}
