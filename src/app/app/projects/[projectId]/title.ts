import type { Metadata } from "next";
import { getDrizzle } from "@/db";
import { teamProject } from "@/lib/projects";
import { requireTeam } from "@/lib/session";

/**
 * A project screen's title in the tab: what it is, then whose, so two
 * projects' Issues are told apart in the tab strip and in history.
 */
export async function projectTitle(
  params: Promise<{ projectId: string }>,
  what: string,
): Promise<Metadata> {
  const [{ projectId }, { team }] = await Promise.all([params, requireTeam()]);
  const project = teamProject(getDrizzle(), team.id, projectId);
  return { title: project ? `${what}, ${project.name}` : what };
}
