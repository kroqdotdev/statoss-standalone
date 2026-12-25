import type { Metadata } from "next";
import { LogsScreen } from "@/app/app/logs/screen";
import { projectTitle } from "../title";

export const dynamic = "force-dynamic";

export function generateMetadata(
  props: PageProps<"/app/projects/[projectId]/logs">,
): Promise<Metadata> {
  return projectTitle(props.params, "Logs");
}

/** Logs of one project. */
export default async function ProjectLogsPage(
  props: PageProps<"/app/projects/[projectId]/logs">,
) {
  const { projectId } = await props.params;
  return <LogsScreen params={await props.searchParams} projectId={projectId} />;
}
