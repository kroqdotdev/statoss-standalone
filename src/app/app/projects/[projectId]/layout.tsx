import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { teamProject } from "@/lib/projects";
import { requireTeam } from "@/lib/session";

/**
 * A project's screens. Nothing is drawn here: the sidebar is their frame.
 * A project that is not the team's is not found; each screen asks again
 * for itself, since a layout is not run on every navigation.
 */
export default async function ProjectLayout(
  props: LayoutProps<"/app/projects/[projectId]">,
) {
  const [{ projectId }, { team }] = await Promise.all([
    props.params,
    requireTeam(),
  ]);
  if (!teamProject(getDrizzle(), team.id, projectId)) notFound();
  return <>{props.children}</>;
}
