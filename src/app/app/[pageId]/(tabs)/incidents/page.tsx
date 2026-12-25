import type { Metadata } from "next";
import { and, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { IncidentForms } from "@/components/app/IncidentForms";
import { IncidentRow } from "@/components/app/IncidentRows";
import { SettingsNav } from "@/components/app/SettingsNav";
import { SheetSection } from "@/components/app/Sheet";
import { pageMonitors } from "@/lib/dashboard-data";
import { allIncidents, maintenancePhase } from "@/lib/incidents";
import { requireTeam } from "@/lib/session";
import { confirmedFollowers } from "@/lib/subscribers";
import { templateViews } from "@/lib/templates";
import { onCallOn } from "@/lib/on-call";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Incidents" };

export default async function Incidents(
  props: PageProps<"/app/[pageId]/incidents">,
) {
  const [{ pageId }, searchParams, { team }] = await Promise.all([
    props.params,
    props.searchParams,
    requireTeam(),
  ]);
  const param = (name: string) => {
    const v = searchParams[name];
    return typeof v === "string" ? v : "";
  };
  const page = getDrizzle()
    .select()
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        visiblePage,
      ),
    )
    .get();
  if (!page) notFound();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const incidents = allIncidents(getDrizzle(), page.id);
  // What is happening now comes first, open incidents before maintenance
  // in progress; windows still to come are listed apart, soonest first.
  const openIncidents = incidents.filter(
    (i) => i.kind === "incident" && i.resolvedAt === null,
  );
  const inProgress = incidents.filter(
    (i) =>
      i.kind === "maintenance" &&
      i.resolvedAt === null &&
      maintenancePhase(i, now) === "in-progress",
  );
  const open = [...openIncidents, ...inProgress];
  const planned = incidents
    .filter(
      (i) =>
        i.kind === "maintenance" &&
        i.resolvedAt === null &&
        maintenancePhase(i, now) === "scheduled",
    )
    .sort((a, b) => a.startedAt - b.startedAt);
  const past = incidents.filter(
    (i) => !open.includes(i) && !planned.includes(i),
  );
  const monitors = pageMonitors(page.id).map((m) => ({
    id: m.id,
    name: m.name,
  }));
  const subscribers = confirmedFollowers(getDrizzle(), page.id);
  const base = `/app/${page.id}/incidents`;
  /** A sentence where a list would be, on its sheet. */
  const none = "px-4 py-3 text-[14.5px] lg:px-5";
  const list = (rows: typeof incidents) => (
    <ul className="sheet-list">
      {rows.map((view) => (
        <IncidentRow key={view.id} view={view} pageId={page.id} now={now} />
      ))}
    </ul>
  );

  return (
    <>
      <SettingsNav
        label="Incident sections"
        items={[
          { href: base, label: "Incidents" },
          { href: `${base}/templates`, label: "Templates" },
        ]}
      />
      <div className="mt-7 grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0 space-y-8">
          {/* On a narrow screen the form is below the list; this goes to it. */}
          <div className="lg:hidden">
            <a href="#open-incident" className="btn-primary btn-sm">
              Open an incident
            </a>
          </div>
          <SheetSection title="Current">
            {open.length === 0 ? (
              <p className={none}>
                Nothing open. Outages open one here by themselves.
              </p>
            ) : (
              list(open)
            )}
          </SheetSection>
          {planned.length > 0 && (
            <SheetSection title="Planned">{list(planned)}</SheetSection>
          )}
          <SheetSection title="Past">
            {past.length === 0 ? (
              <p className={none}>No past incidents.</p>
            ) : (
              list(past)
            )}
          </SheetSection>
        </div>
        <aside id="open-incident" className="scroll-mt-6">
          <div className="panel p-5 lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto">
            <IncidentForms
              pageId={page.id}
              monitors={monitors}
              now={now}
              subscribers={subscribers}
              templates={templateViews(getDrizzle(), page.id)}
              internalAllowed={onCallOn()}
              prefill={
                param("title") === ""
                  ? undefined
                  : {
                      title: param("title").slice(0, 120),
                      message: param("message").slice(0, 4000),
                      impact: param("impact"),
                      monitorIds: monitors
                        .filter((m) => m.id === param("monitor"))
                        .map((m) => m.id),
                    }
              }
            />
          </div>
        </aside>
      </div>
    </>
  );
}
