import type { Metadata } from "next";
import { incidentFromFile } from "@/app/app/config-file";
import { FromFile } from "@/components/app/FromFile";
import { and, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import {
  EditIncidentFold,
  EndMaintenanceForm,
  PostmortemFold,
  UpdateComposer,
} from "@/components/app/IncidentDetailForms";
import {
  IncidentChip,
  incidentMenu,
  incidentStateLine,
} from "@/components/app/IncidentRows";
import { IncidentUpdates } from "@/components/app/IncidentUpdates";
import { MenuButton } from "@/components/app/Menu";
import { PageHeader } from "@/components/app/PageHeader";
import { AroundThen } from "@/components/app/projects/AroundThen";
import { RepeatLine } from "@/components/app/RepeatLine";
import { SheetSection } from "@/components/app/Sheet";
import {
  IMPACT_LABELS,
  maintenancePhase,
  updateAuthors,
} from "@/lib/incidents";
import { pageIncident } from "@/lib/incident-ops";
import { incidentView } from "@/lib/incidents";
import { requireTeam } from "@/lib/session";
import { pageMonitors } from "@/lib/dashboard-data";
import { confirmedFollowers } from "@/lib/subscribers";
import { draftsEnabled } from "@/lib/drafts";
import { AlertStatusChip, SeverityChip } from "@/components/app/AlertList";
import { PublishIncidentForm } from "@/components/app/IncidentOnCall";
import { incidentAlerts, incidentIssues } from "@/lib/incident-alerts";
import { incidentWindow } from "@/lib/around";
import { shortId } from "@/lib/issues";
import { onCallOn } from "@/lib/on-call";
import { pageUrl } from "@/lib/pages";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Incident" };

const IMPACT_DOT = {
  none: "bg-rule-strong",
  degraded: "bg-slow",
  partial: "bg-fail",
  major: "bg-fail",
} as const;

export default async function IncidentPage(
  props: PageProps<"/app/[pageId]/incidents/[incidentId]">,
) {
  const [{ pageId, incidentId }, searchParams, { team }] = await Promise.all([
    props.params,
    props.searchParams,
    requireTeam(),
  ]);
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
  // Looked up under the page, so another account's incident id is a 404.
  const row = pageIncident(getDrizzle(), page.id, incidentId);
  const view = row ? incidentView(getDrizzle(), row.id) : undefined;
  if (!view) notFound();
  const fromFile = incidentFromFile(getDrizzle(), row!);
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  // On-call: the alerts behind it, and publishing an internal one.
  const onCall = onCallOn();
  const alerts = onCall ? incidentAlerts(getDrizzle(), view.id) : [];
  const issues = onCall ? incidentIssues(getDrizzle(), view.id) : [];
  const authors = updateAuthors(
    getDrizzle(),
    view.updates.map((u) => u.id),
  );
  const maintenance = view.kind === "maintenance";
  const over = maintenance
    ? maintenancePhase(view, now) === "completed"
    : view.resolvedAt !== null;
  const editing = searchParams.edit === "1";
  const base = `/app/${page.id}`;
  const subscribers = confirmedFollowers(getDrizzle(), page.id);
  const monitors = pageMonitors(page.id).map((m) => ({
    id: m.id,
    name: m.name,
  }));
  const editHref = `${base}/incidents/${view.id}?edit=1#edit`;
  const incident = {
    id: view.id,
    kind: view.kind,
    title: view.title,
    status: view.status,
    impact: view.impact,
    startedAt: view.startedAt,
    endsAt: view.endsAt,
    over,
    auto: view.auto,
    postmortem: view.postmortem ?? "",
    monitorIds: view.monitors.map((m) => m.id),
    monitorStates: view.monitors.map((m) => ({ id: m.id, impact: m.impact })),
    // Internal: nobody is told, so the forms do not offer to.
    quiet: (row?.quiet ?? false) || view.internal === true,
    remind: { day: row?.remindDay ?? false, hour: row?.remindHour ?? true },
  };

  return (
    <>
      <PageHeader
        crumbs={[
          { href: base, label: page.name },
          { href: `${base}/incidents`, label: "Incidents" },
        ]}
        title={view.title}
        beside={
          <span className="flex flex-wrap items-center gap-2">
            <IncidentChip view={view} now={now} />
            {view.internal && (
              <span className="chip bg-bg-sunken text-muted">Internal</span>
            )}
          </span>
        }
        sub={
          <>
            {maintenance ? "Maintenance. " : ""}
            {incidentStateLine(view, now)}
            {view.auto && !over ? ", opened automatically" : ""}.
            {!maintenance && view.impact !== "none"
              ? ` ${IMPACT_LABELS[view.impact]}.`
              : ""}
          </>
        }
        actions={
          <>
            {!view.internal && (
              <a
                href={`${pageUrl(page)}/incidents/${view.id}`}
                target="_blank"
                rel="noreferrer"
                className="btn-secondary"
              >
                Open on the page
              </a>
            )}
            <MenuButton
              label={`More for ${view.title}`}
              items={[
                {
                  label: maintenance
                    ? "Edit the window"
                    : "Edit title and impact",
                  href: editHref,
                },
                ...incidentMenu(view, page.id, now, { onPage: true }),
              ]}
            />
          </>
        }
      />
      {fromFile && <FromFile what={fromFile} className="mb-6" />}

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0">
          <section>
            <h2 className="display-sm text-[1.25rem]">Affects</h2>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {view.monitors.length === 0 ? (
                <span className="text-muted text-[14.5px]">The whole page</span>
              ) : (
                view.monitors.map((m) => (
                  <span
                    key={m.id}
                    className="chip bg-bg-sunken text-ink h-[26px] text-[13px]"
                  >
                    <span
                      aria-hidden="true"
                      className={`size-[7px] rounded-full ${IMPACT_DOT[m.impact]}`}
                    />
                    {m.name}
                  </span>
                ))
              )}
              <Link href={editHref} className="btn-secondary btn-sm">
                Choose
              </Link>
            </div>
          </section>
          {view.repeat && (
            <div className="mt-4">
              <RepeatLine incidentId={view.id} repeat={view.repeat} now={now} />
            </div>
          )}

          {alerts.length > 0 && (
            <SheetSection title="Alerts" className="mt-8">
              <ul className="sheet-list">
                {alerts.map((a) => (
                  <li
                    key={a.id}
                    className="flex flex-wrap items-center gap-2 px-4 py-2.5 lg:px-5"
                  >
                    <SeverityChip severity={a.severity} />
                    <AlertStatusChip status={a.status} />
                    <Link
                      href={`${base}/alerts/${a.id}`}
                      className="text-[14.5px] underline-offset-4 hover:underline"
                    >
                      #{a.number} {a.summary}
                    </Link>
                  </li>
                ))}
              </ul>
            </SheetSection>
          )}
          {issues.length > 0 && (
            <SheetSection title="Issues" className="mt-8">
              <ul className="sheet-list">
                {issues.map((i) => (
                  <li
                    key={i.id}
                    className="px-4 py-2.5 text-[14.5px] break-words lg:px-5"
                  >
                    <Link
                      href={`/app/issues/${i.id}`}
                      className="underline-offset-4 hover:underline"
                    >
                      <span className="font-mono text-[13px]">
                        {shortId(i.slug, i.num)}
                      </span>{" "}
                      {i.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </SheetSection>
          )}

          {/* What else happened in the project then; a planned window has no such question. */}
          {!maintenance && (
            <AroundThen
              teamId={team.id}
              page={page}
              what="incident"
              moment={view.startedAt}
              window={incidentWindow(view, now)}
              now={now}
              className="mt-8"
            />
          )}

          <SheetSection title="Updates" className="mt-8">
            <IncidentUpdates
              incidentId={view.id}
              updates={view.updates.map((u) => ({
                ...u,
                author: authors.get(u.id) ?? null,
              }))}
              opened={{
                at: view.startedAt,
                kind: view.kind,
                auto: view.auto,
                planned: maintenance && view.startedAt > now,
              }}
              now={now}
            />
          </SheetSection>

          {!maintenance && (
            <PostmortemFold incident={incident} drafts={draftsEnabled()} />
          )}

          <EditIncidentFold
            incident={incident}
            monitors={monitors}
            subscribers={subscribers}
            open={editing}
          />
        </div>

        <aside>
          <div className="panel p-5 lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:overflow-y-auto">
            {view.internal && (
              <div className="border-rule mb-5 border-b pb-5">
                <PublishIncidentForm incidentId={view.id} canTell={!over} />
              </div>
            )}
            <UpdateComposer
              incident={incident}
              subscribers={subscribers}
              drafts={draftsEnabled()}
            />
            {maintenance && !over && (
              <EndMaintenanceForm
                incident={incident}
                subscribers={subscribers}
              />
            )}
          </div>
        </aside>
      </div>
    </>
  );
}
