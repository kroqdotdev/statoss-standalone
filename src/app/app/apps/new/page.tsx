import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { and, asc, eq } from "drizzle-orm";
import { NewAppForm } from "@/components/app/AppForms";
import { PageHeader } from "@/components/app/PageHeader";
import { PlatformMark } from "@/components/app/PlatformMark";
import { InProject } from "@/components/app/shell/InProject";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { PLATFORMS } from "@/lib/apps";
import { teamProjects } from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { canManage } from "@/lib/teams";
import { visiblePage } from "@/lib/page-visibility";

export const metadata: Metadata = { title: "New app" };

/** A new app, in one of the team's projects or in a new one of its name. */
export default async function NewAppPage(props: PageProps<"/app/apps/new">) {
  const { team } = await requireTeam();
  if (!canManage(team)) redirect("/app/apps");
  const wanted = (await props.searchParams).project;
  const db = getDrizzle();
  const projects = teamProjects(db, team.id);
  const into =
    typeof wanted === "string"
      ? projects.find((p) => p.id === wanted)
      : undefined;
  // A project that is not the team's is not found.
  if (wanted !== undefined && !into) notFound();
  const pages = db
    .select({
      id: statusPage.id,
      name: statusPage.name,
      projectId: statusPage.projectId,
    })
    .from(statusPage)
    .where(and(eq(statusPage.userId, team.id), visiblePage))
    .orderBy(asc(statusPage.name))
    .all();
  return (
    <>
      {into && <InProject id={into.id} />}
      <PageHeader
        crumbs={[
          into
            ? { href: projectPath(into.id, "settings"), label: into.name }
            : { href: "/app/apps", label: "Apps" },
        ]}
        title="New app"
        sub="Each app gets its own DSN and issue ids."
      />
      <div className="max-w-[44rem]">
        <NewAppForm
          platforms={PLATFORMS.map((p) => ({
            id: p.id,
            name: p.name,
            mark: <PlatformMark platform={p.id} />,
          }))}
          pages={pages}
          projects={projects.map((p) => ({ id: p.id, name: p.name }))}
          project={into?.id ?? null}
        />
      </div>
    </>
  );
}
