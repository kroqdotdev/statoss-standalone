import type { Metadata } from "next";
import { ProjectPages } from "@/components/app/projects/ProjectPages";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/monitors">,
): Promise<Metadata> {
  return projectTitle(props.params, "Monitors");
}

/** A project's Monitors: its one status page's, or its pages to pick from. */
export default async function ProjectMonitors(
  props: PageProps<"/app/projects/[projectId]/monitors">,
) {
  const { projectId } = await props.params;
  return (
    <ProjectPages projectId={projectId} title="Monitors" tab="/monitors" />
  );
}
