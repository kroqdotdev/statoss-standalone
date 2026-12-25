import { serverLimits } from "@/lib/server-limits";
import type { Metadata } from "next";
import { asc, inArray } from "drizzle-orm";
import { getDrizzle } from "@/db";
import { alertSource } from "@/db/schema";
import { AddSourceForm } from "@/components/app/SourceForms";
import { SourceList, type SourceListRow } from "@/components/app/SourceList";
import { ruleOfSource } from "@/lib/issue-alerts";
import { logRuleOfSource } from "@/lib/log-alerts";
import { sourceCount } from "@/lib/on-call";
import { onCallPages, rowProjects, sourcePlaces } from "@/lib/on-call-views";
import { requireTeam } from "@/lib/session";
import { canManage } from "@/lib/teams";
import { OnCallHeader } from "../header";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Sources" };

/** Where alerts come in, on every page: keys senders post to, and the rules that open alerts. */
export default async function Sources() {
  const { team } = await requireTeam();
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const pages = onCallPages(db, team.id);
  const names = new Map(pages.map((p) => [p.id, p.name]));
  // Status pages, and each project's on-call, made with its first source.
  const places = sourcePlaces(db, team.id, pages);
  // With several projects each source says whose it is.
  const projectOf = rowProjects(pages);
  const manager = canManage(team);
  const limit = serverLimits().alertSources;
  const used = sourceCount(db, team.id);
  const sources =
    pages.length === 0
      ? []
      : db
          .select()
          .from(alertSource)
          .where(
            inArray(
              alertSource.pageId,
              pages.map((p) => p.id),
            ),
          )
          .orderBy(asc(alertSource.createdAt), asc(alertSource.id))
          .all();
  const rows: SourceListRow[] = sources.flatMap((s) => {
    // A rule's source opens on its rule.
    const rule =
      s.kind === "issues"
        ? ruleOfSource(db, s.id)
        : s.kind === "logs"
          ? logRuleOfSource(db, s.id)
          : undefined;
    if (s.kind !== "key" && !rule) return [];
    return [
      {
        id: s.id,
        pageId: s.pageId,
        pageName: names.get(s.pageId) ?? "A page",
        project: projectOf(s.pageId),
        name: s.name,
        kind: s.kind,
        href:
          s.kind === "key"
            ? `/app/${s.pageId}/alerts/sources/${s.id}`
            : s.kind === "issues"
              ? `/app/apps/${rule!.appId}/alerts/${rule!.ruleId}`
              : `/app/apps/${rule!.appId}/log-alerts/${rule!.ruleId}`,
        lastEventAt: s.lastEventAt,
        ownRouting: s.ownRouting,
      },
    ];
  });
  // Keys first, by project and page; rules after.
  rows.sort(
    (a, b) =>
      Number(a.kind !== "key") - Number(b.kind !== "key") ||
      (a.project?.name ?? "").localeCompare(b.project?.name ?? "") ||
      a.pageName.localeCompare(b.pageName),
  );
  return (
    <>
      <OnCallHeader teamId={team.id} />
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section>
          <p className="text-muted mb-3 text-[13.5px]">
            {used} of {limit} sources this server allows.
          </p>
          <SourceList
            rows={rows}
            now={now}
            manager={manager}
            showPage
            empty="No sources yet."
          />
        </section>
        <aside>
          <div className="panel p-5">
            <h2 className="text-[16px] font-medium">Add a source</h2>
            <div className="mt-3">
              {!manager ? (
                <p className="text-muted text-[14.5px]">
                  The team&apos;s owner and admins add sources.
                </p>
              ) : places.length === 0 ? (
                <p className="text-muted text-[14.5px]">
                  Sources go on a status page or a project. Make one first.
                </p>
              ) : (
                <AddSourceForm
                  pageId={places[0].id}
                  pages={places}
                  full={
                    used >= limit
                      ? `This server allows ${limit} sources.`
                      : null
                  }
                />
              )}
            </div>
          </div>
        </aside>
      </div>
    </>
  );
}
