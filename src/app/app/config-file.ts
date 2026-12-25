import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@/db";
import { provisioned } from "@/db/schema";

/**
 * What config.yaml sets on a page it made: its name, the columns the file
 * gives, and its address when the file names the page by it. Every apply
 * writes them again, so the dashboard shows them and does not change them.
 * Null for a page made in the dashboard.
 */
export function pageFromFile(
  db: Pick<Db, "select">,
  page: { id: string; slug: string },
): string[] | null {
  const mark = db
    .select()
    .from(provisioned)
    .where(
      and(
        eq(provisioned.kind, "page"),
        eq(provisioned.itemId, page.id),
        isNull(provisioned.goneAt),
      ),
    )
    .get();
  if (!mark) return null;
  const given = Array.isArray(mark.detail.given)
    ? mark.detail.given.filter((k): k is string => typeof k === "string")
    : [];
  return ["name", ...given, ...(mark.key === page.slug ? ["slug"] : [])];
}

/**
 * Whether an incident or a maintenance window came from the files: an
 * incident from the incidents folder, a window (or the series it is one
 * of) from config.yaml. An edit of either lasts until its file changes.
 */
export function incidentFromFile(
  db: Pick<Db, "select">,
  row: { id: string; seriesId: string | null },
): "incident" | "maintenance" | null {
  const ids = row.seriesId ? [row.id, row.seriesId] : [row.id];
  const marks = db
    .select({ kind: provisioned.kind })
    .from(provisioned)
    .where(and(inArray(provisioned.itemId, ids), isNull(provisioned.goneAt)))
    .all();
  if (marks.some((m) => m.kind === "incident")) return "incident";
  if (marks.some((m) => m.kind === "maintenance")) return "maintenance";
  return null;
}
