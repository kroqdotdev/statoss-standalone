import type { Metadata } from "next";
import { ReleasesScreen } from "@/app/app/releases/screen";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/releases">,
): Promise<Metadata> {
  return projectTitle(props.params, "Releases");
}

/** Releases of one project. */
export default async function ProjectReleasesPage(
  props: PageProps<"/app/projects/[projectId]/releases">,
) {
  const { projectId } = await props.params;
  return (
    <ReleasesScreen params={await props.searchParams} projectId={projectId} />
  );
}
