import { serverLimits } from "@/lib/server-limits";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { NewPageForm, NewProjectForm } from "@/components/app/NewPageForm";
import { SetupSteps } from "@/components/app/SetupSteps";
import { InProject } from "@/components/app/shell/InProject";
import { getDrizzle } from "@/db";
import { countOwnedPages } from "@/lib/dashboard-data";
import { env } from "@/lib/env";
import { teamProject, teamProjects } from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { requireTeam } from "@/lib/session";

export async function generateMetadata(
  props: PageProps<"/app/new">,
): Promise<Metadata> {
  const { project } = await props.searchParams;
  return { title: project ? "Add a status page" : "New project" };
}

/**
 * New project: a project with its first status page and app, from one
 * address. Where the server has no room for another status page, a project
 * by name alone. With ?project=<id>, a status page added to that project.
 */
export default async function NewPage(props: PageProps<"/app/new">) {
  const { team } = await requireTeam();
  const wanted = (await props.searchParams).project;
  const db = getDrizzle();
  const into =
    typeof wanted === "string" ? teamProject(db, team.id, wanted) : undefined;
  // A project that is not the team's is not found.
  if (wanted !== undefined && !into) notFound();
  const limits = serverLimits();
  const room = countOwnedPages(team.id) < limits.pages;
  const hasProjects = teamProjects(db, team.id).length > 0;
  const root = env.rootDomain;
  const has =
    limits.pages === 1
      ? "This server allows one status page per team."
      : `This server allows ${limits.pages} status pages per team.`;
  return (
    <>
      {into && <InProject id={into.id} />}
      {(into || hasProjects) && (
        <p className="text-[13.5px]">
          <Link
            href={into ? projectPath(into.id) : "/app/projects"}
            className="text-muted hover:text-ink"
          >
            {into ? into.name : "Projects"}
          </Link>
        </p>
      )}
      <div
        className={`grid max-w-[30rem] gap-10 ${into || hasProjects ? "mt-6" : ""}`}
      >
        <div>
          <h1 className="display-sm text-[2.3rem]">
            {into ? "Add a status page" : "New project"}
          </h1>
          {room ? (
            <>
              <div className="mt-3">
                <SetupSteps current={1} />
              </div>
              <NewPageForm
                addressPrefix={
                  root
                    ? "https://"
                    : `${env.appUrl.replace(/^https?:\/\//, "")}/s/`
                }
                addressSuffix={root ? `.${root}` : ""}
                projectId={into?.id ?? null}
              />
            </>
          ) : into ? (
            <p className="text-muted mt-3 text-[14.5px]">{has}</p>
          ) : (
            <>
              <p className="text-muted mt-3 text-[14.5px]">{has}</p>
              <NewProjectForm />
            </>
          )}
        </div>
      </div>
    </>
  );
}
