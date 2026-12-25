import type { Metadata } from "next";
import { ProjectPages } from "@/components/app/projects/ProjectPages";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/incidents">,
): Promise<Metadata> {
  return projectTitle(props.params, "Incidents");
}

/** A project's Incidents: its one status page's, or its pages to pick from. */
export default async function ProjectIncidents(
  props: PageProps<"/app/projects/[projectId]/incidents">,
) {
  const { projectId } = await props.params;
  return (
    <ProjectPages projectId={projectId} title="Incidents" tab="/incidents" />
  );
}
