import { serverLimits } from "@/lib/server-limits";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { PageHeader } from "@/components/app/PageHeader";
import { AddSourceForm } from "@/components/app/SourceForms";
import { SourceList, type SourceListRow } from "@/components/app/SourceList";
import { ownedPage } from "@/lib/dashboard-data";
import { onCallOn, pageSources, sourceCount } from "@/lib/on-call";
import { placeName, placeOf, placeTitle } from "@/lib/on-call-place";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Sources" };

/** One page's sources; every page's are under On-call, Sources. */
export default async function Sources(
  props: PageProps<"/app/[pageId]/alerts/sources">,
) {
  const { pageId } = await props.params;
  const { team, page } = await ownedPage(pageId, true);
  if (!onCallOn()) notFound();
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const manager = canManage(team);
  const limit = serverLimits().alertSources;
  const used = sourceCount(db, team.id);
  // A project's on-call page reads as "On-call for Shop".
  const place = placeOf(db, page);
  const rows: SourceListRow[] = pageSources(db, page.id).map((s) => ({
    id: s.id,
    pageId: page.id,
    pageName: placeName(place),
    name: s.name,
    kind: "key",
    href: `/app/${page.id}/alerts/sources/${s.id}`,
    lastEventAt: s.lastEventAt,
    ownRouting: s.ownRouting,
  }));
  return (
    <div>
      <PageHeader
        crumbs={[
          { href: "/app/on-call", label: "On-call" },
          { href: "/app/on-call/sources", label: "Sources" },
        ]}
        title={placeTitle(place)}
        sub={`${used} of ${limit} sources this server allows.`}
      />
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section>
          <SourceList
            rows={rows}
            now={now}
            manager={manager}
            empty={
              place.internal
                ? "No sources yet."
                : "No sources on this page yet."
            }
          />
        </section>
        <aside>
          <div className="panel p-5">
            <h2 className="text-[16px] font-medium">Add a source</h2>
            <div className="mt-3">
              {manager ? (
                <AddSourceForm
                  pageId={page.id}
                  full={
                    used >= limit
                      ? `This server allows ${limit} sources.`
                      : null
                  }
                />
              ) : (
                <p className="text-muted text-[14.5px]">
                  The team&apos;s owner and admins add sources.
                </p>
              )}
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
}
