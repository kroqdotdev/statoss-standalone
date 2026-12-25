import { and, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CopyButton } from "@/components/app/CopyButton";
import { PageHeader } from "@/components/app/PageHeader";
import { StatusChip } from "@/components/app/StatusChip";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { pageStatusNow } from "@/lib/dashboard-data";
import { currentIncidents, maintenancePhase } from "@/lib/incidents";
import { pageUrl } from "@/lib/pages";
import { teamProject } from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { requireTeam } from "@/lib/session";
import { confirmedSubscriberCount } from "@/lib/subscribers";

/**
 * The frame round a page's tabs: a trail back to the list, the name with
 * its state, the address, the two things an owner comes to do, and the
 * tabs. An incident's own page sits outside this frame with a header of
 * its own.
 */
export default async function PageLayout(props: LayoutProps<"/app/[pageId]">) {
  const [{ pageId }, { team }] = await Promise.all([
    props.params,
    requireTeam(),
  ]);
  const db = getDrizzle();
  const page = db
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        visiblePage,
      ),
    )
    .get();
  if (!page) notFound();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const summary = pageStatusNow(page, now);
  const url = pageUrl(page);
  // Open incidents and maintenance running now, internal ones too.
  const open = currentIncidents(db, page.id, now, undefined, true).filter(
    (i) => i.kind === "incident" || maintenancePhase(i, now) === "in-progress",
  ).length;
  const base = `/app/${page.id}`;
  const project = page.projectId
    ? teamProject(db, team.id, page.projectId)
    : undefined;

  return (
    <>
      <PageHeader
        crumbs={[
          project
            ? { href: projectPath(project.id), label: project.name }
            : { href: "/app/projects", label: "Projects" },
        ]}
        title={page.name}
        beside={
          <StatusChip
            status={summary.overall}
            label={summary.monitorCount === 0 ? "No monitors" : undefined}
          />
        }
        sub={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <a href={url} target="_blank" rel="noreferrer" className="link">
              {url.replace(/^https?:\/\//, "")}
            </a>
            <CopyButton text={url} className="btn-ghost btn-sm -my-1.5" />
          </span>
        }
        actions={
          <>
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="btn-secondary"
            >
              Open the page
            </a>
            <Link href={`${base}/incidents`} className="btn-primary">
              Post an incident
            </Link>
          </>
        }
        tabs={[
          { href: base, label: "Overview" },
          {
            href: `${base}/monitors`,
            label: "Monitors",
            count: summary.checkedCount,
          },
          { href: `${base}/incidents`, label: "Incidents", count: open },
          {
            href: `${base}/subscribers`,
            label: "Subscribers",
            count: confirmedSubscriberCount(db, page.id),
          },
          { href: `${base}/settings`, label: "Settings" },
        ]}
        tabsLabel={`${page.name} sections`}
      />
      {props.children}
    </>
  );
}
