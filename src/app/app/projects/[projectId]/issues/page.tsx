import type { Metadata } from "next";
import { IssuesScreen } from "@/app/app/issues/screen";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/issues">,
): Promise<Metadata> {
  return projectTitle(props.params, "Issues");
}

/** Issues of one project. */
export default async function ProjectIssuesPage(
  props: PageProps<"/app/projects/[projectId]/issues">,
) {
  const { projectId } = await props.params;
  return (
    <IssuesScreen params={await props.searchParams} projectId={projectId} />
  );
}
