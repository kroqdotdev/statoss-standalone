import type { Metadata } from "next";
import { ProjectPages } from "@/components/app/projects/ProjectPages";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/status-page">,
): Promise<Metadata> {
  return projectTitle(props.params, "Status page");
}

/** A project's Status page: its one status page's, or its pages to pick from. */
export default async function ProjectStatusPage(
  props: PageProps<"/app/projects/[projectId]/status-page">,
) {
  const { projectId } = await props.params;
  return <ProjectPages projectId={projectId} title="Status page" tab="" />;
}
