import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppMark } from "@/components/app/AppMark";
import { EmptyState } from "@/components/app/EmptyState";
import { FormSection } from "@/components/app/FormSection";
import { PageHeader } from "@/components/app/PageHeader";
import {
  MoveForm,
  ProjectGeneralForm,
  RemoveProjectForm,
} from "@/components/app/projects/ProjectForms";
import { getDrizzle } from "@/db";
import {
  markerOf,
  projectApps,
  projectPages,
  projectOnCallHolds,
  teamProjects,
} from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/settings">,
): Promise<Metadata> {
  return projectTitle(props.params, "Project settings");
}

/** A list on a sheet, and a row of it. */
const ROWS = "sheet sheet-list";
const ROW = "flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 lg:px-5";

/**
 * A project's settings: what it is called, the apps and status pages it
 * holds and moving them to another project, and removing it once it is
 * empty. A team's only project has no other to move to and is not
 * removed, so it is its name, its apps and its pages. Anyone in the team
 * reads them; the owner and admins change them.
 */
export default async function ProjectSettingsPage(
  props: PageProps<"/app/projects/[projectId]/settings">,
) {
  const [{ projectId }, { team }] = await Promise.all([
    props.params,
    requireTeam(),
  ]);
  const db = getDrizzle();
  const all = teamProjects(db, team.id);
  const project = all.find((p) => p.id === projectId);
  if (!project) notFound();
  const manager = canManage(team);
  const marks = markerOf(all);
  const pages = projectPages(db, project.id);
  const apps = projectApps(db, project.id);
  const others = manager
    ? all
        .filter((p) => p.id !== project.id)
        .map((p) => ({ id: p.id, name: p.name }))
    : [];
  return (
    <>
      <PageHeader
        crumbs={[{ href: projectPath(project.id), label: project.name }]}
        title="Project settings"
        // A team with one project has no list of them to make one from.
        actions={
          manager &&
          all.length === 1 && (
            <Link href="/app/new" className="btn-secondary">
              New project
            </Link>
          )
        }
      />
      <div className="max-w-[40rem]">
        <FormSection title="General">
          <ProjectGeneralForm
            project={{
              id: project.id,
              name: project.name,
              slug: project.slug,
              hue: project.hue,
            }}
            canEdit={manager}
          />
        </FormSection>

        <FormSection title="Apps and keys" id="apps">
          {apps.length === 0 ? (
            <EmptyState
              action={
                manager && (
                  <Link
                    href={`/app/apps/new?project=${project.id}`}
                    className="btn-secondary btn-sm"
                  >
                    New app
                  </Link>
                )
              }
            >
              No apps yet.
            </EmptyState>
          ) : (
            <ul className={ROWS}>
              {apps.map((a) => (
                <li key={a.id} className={ROW}>
                  <div className="flex min-w-0 flex-1 basis-[12rem] items-center gap-2.5">
                    <AppMark mark={marks.ofApp(a)} />
                    <Link
                      href={`/app/apps/${a.id}`}
                      className="min-w-0 font-medium break-words underline-offset-4 hover:underline"
                    >
                      {a.name}
                    </Link>
                  </div>
                  {manager && (
                    <Link
                      href={`/app/apps/${a.id}/settings#keys`}
                      aria-label={`Keys of ${a.name}`}
                      className="link text-[14px]"
                    >
                      Keys
                    </Link>
                  )}
                  {others.length > 0 && (
                    <MoveForm
                      kind="app"
                      id={a.id}
                      name={a.name}
                      targets={others}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          {manager && apps.length > 0 && (
            <p className="mt-4">
              <Link
                href={`/app/apps/new?project=${project.id}`}
                className="btn-secondary"
              >
                New app
              </Link>
            </p>
          )}
        </FormSection>

        <FormSection title="Status pages" id="pages">
          {pages.length === 0 ? (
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
          ) : (
            <ul className={ROWS}>
              {pages.map((p) => (
                <li key={p.id} className={ROW}>
                  <Link
                    href={`/app/${p.id}/settings`}
                    className="min-w-0 flex-1 basis-[12rem] font-medium break-words underline-offset-4 hover:underline"
                  >
                    {p.name}
                  </Link>
                  {others.length > 0 && (
                    <MoveForm
                      kind="page"
                      id={p.id}
                      name={p.name}
                      targets={others}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          {pages.length > 0 && (
            <p className="mt-4">
              <Link
                href={`/app/new?project=${project.id}`}
                className="btn-secondary"
              >
                Add a status page
              </Link>
            </p>
          )}
        </FormSection>

        {/* A team's only project is not removed: it is the team's dashboard. */}
        {manager && all.length > 1 && (
          <FormSection title="Remove project" danger>
            {pages.length === 0 && apps.length === 0 ? (
              <RemoveProjectForm
                projectId={project.id}
                name={project.name}
                onCall={projectOnCallHolds(db, project.id)}
              />
            ) : (
              <p className="text-muted text-[14.5px]">
                Removed with its last status page or app.
              </p>
            )}
          </FormSection>
        )}
      </div>
    </>
  );
}
