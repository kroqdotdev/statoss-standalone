import type { Metadata } from "next";
import { ExploreScreen } from "@/app/app/explore/screen";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/explore">,
): Promise<Metadata> {
  return projectTitle(props.params, "Events");
}

/** Events of one project. */
export default async function ProjectExplorePage(
  props: PageProps<"/app/projects/[projectId]/explore">,
) {
  const { projectId } = await props.params;
  return (
    <ExploreScreen params={await props.searchParams} projectId={projectId} />
  );
}
