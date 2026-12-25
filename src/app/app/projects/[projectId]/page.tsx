import { serverLimits } from "@/lib/server-limits";
import { ERRORS_OFF_LINE, errorsOff } from "@/components/app/ErrorsOff";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppMark } from "@/components/app/AppMark";
import { SeverityChip } from "@/components/app/AlertList";
import { changeOf, Figure, Figures } from "@/components/app/charts/Figure";
import { EmptyState } from "@/components/app/EmptyState";
import { IncidentRow } from "@/components/app/IncidentRows";
import { RowMenuButton } from "@/components/app/Menu";
import { PageHeader } from "@/components/app/PageHeader";
import { AppRows } from "@/components/app/projects/AppRows";
import { DayTimeline } from "@/components/app/projects/DayTimeline";
import { PageRow } from "@/components/app/projects/PageRow";
import { StateDot, stateWords } from "@/components/app/projects/StateDot";
import { SheetSection } from "@/components/app/Sheet";
import { LocalTime } from "@/components/LocalTime";
import { onCallSettingsPath } from "@/lib/on-call-place";
import { getDrizzle } from "@/db";
import {
  formatCount,
  formatDuration,
  formatPercent,
  pluralize,
} from "@/lib/format";
import type { AlertRow } from "@/lib/on-call-views";
import { readPageLead } from "@/lib/page-lead";
import { pageUrl } from "@/lib/pages";
import {
  PROJECT_EVENTS,
  projectOverview,
  shareChange,
} from "@/lib/project-overview";
import {
  markerOf,
  ON_CALL_ALERTS_KEEP,
  projectPages,
  teamProjects,
} from "@/lib/projects";
import { projectPath } from "@/lib/scope";
import { requireTeam } from "@/lib/session";
import { shellFor, type Trouble } from "@/lib/shell";
import { canManage } from "@/lib/teams";

export const dynamic = "force-dynamic";

export async function generateMetadata(
  props: PageProps<"/app/projects/[projectId]">,
): Promise<Metadata> {
  const [{ projectId }, { team }] = await Promise.all([
    props.params,
    requireTeam(),
  ]);
  const p = teamProjects(getDrizzle(), team.id).find((x) => x.id === projectId);
  return { title: p?.name ?? "Project" };
}

/** A row on a sheet: its sides, and hairlines between it and the next. */
const ROW = "px-4 py-3 lg:px-5";
const LIST = "sheet-list";
/** A figure with no reading yet. */
const NONE = (
  <span className="text-muted">
    <span aria-hidden="true">&ndash;</span>
    <span className="sr-only">none</span>
  </span>
);

/**
 * A project's overview, where a person lands to see how one product is
 * doing: its monitors in a sentence, the day's figures, what needs someone
 * in it now, its apps, its status pages and the last day's events. The
 * sentence is on the paper; each part below the figures is a heading on
 * the paper with its list on a sheet, and on a wide screen the last day
 * runs down the right as a rail, on the paper. A project of one status
 * page and no app is that page: it leads as the page's own Overview does,
 * and lists the page's open incidents and maintenance after Needs you.
 */
export default async function ProjectOverview(
  props: PageProps<"/app/projects/[projectId]">,
) {
  const [{ projectId }, { team }, query] = await Promise.all([
    props.params,
    requireTeam(),
    props.searchParams,
  ]);
  const db = getDrizzle();
  const all = teamProjects(db, team.id);
  // Its last page or app was just removed, and its on-call's sources or alerts kept it.
  const kept = query.kept === "on-call";
  const project = all.find((p) => p.id === projectId);
  if (!project) notFound();
  // Read once for the request: the frame around this page shows the same.
  const shell = shellFor(team.id);
  const now = shell.now;
  const held = shell.projects.find((p) => p.id === project.id);
  if (!held) notFound();
  const pages = held.pages;
  const pageIds = new Set(pages.map((p) => p.id));
  const pageName = new Map(pages.map((p) => [p.id, p.name]));
  // Each page's public address, for its row's menu.
  const limits = serverLimits();
  const rows = projectPages(db, project.id);
  const address = new Map(rows.map((p) => [p.id, pageUrl(p)]));
  const manager = canManage(team);
  const marks = markerOf(all);
  // Events and log lines are in ClickHouse: what it does not answer comes
  // back null and reads "?", and the rest of the page stands.
  const data = await projectOverview(team.id, held, shell);
  const errors = data.hasErrors;
  const issuesHref = `${projectPath(project.id, "issues")}?tab=review`;
  // One page and no app: the page's own sentence and figures lead, read
  // as its Overview reads them; null while it has no monitor.
  const only =
    pages.length === 1 && data.apps.length === 0
      ? rows.find((p) => p.id === pages[0].id)
      : undefined;
  const lead = only ? readPageLead(team.id, only, limits, now) : null;
  const sentence = lead ? lead.sentence : data.sentence;

  const inProject = (t: Trouble) => pageIds.has(t.pageId);
  const down = shell.pulse.down.filter(inProject);
  const slow = shell.pulse.slow.filter(inProject);
  const review = held.review;
  const apps = data.apps;
  const figures = lead
    ? lead.figures.map((f) => (
        <Figure
          key={f.key}
          value={f.value ?? NONE}
          name={f.value ?? "none"}
          label={f.label}
          tone={f.tone}
          // The day's checks moved as the project's did, hour by hour.
          change={
            f.key === "checks"
              ? shareChange(data.checks, data.checksBefore, "the day before")
              : null
          }
          spark={f.key === "checks" ? data.checkSpark : null}
          sparkFitted
        />
      ))
    : [
        data.checks.total > 0 && (
          <Figure
            key="checks"
            value={formatPercent(data.checks.up, data.checks.total)}
            label="checks passed, last 24 hours"
            change={shareChange(
              data.checks,
              data.checksBefore,
              "the day before",
            )}
            spark={data.checkSpark}
            sparkFitted
          />
        ),
        data.errors !== undefined && (
          <Figure
            key="errors"
            value={data.errors === null ? "?" : formatCount(data.errors.day)}
            label="events, last 24 hours"
            change={
              // Nothing on either day has nothing to compare.
              data.errors && data.errors.day + data.errors.before > 0
                ? changeOf(
                    data.errors.day,
                    data.errors.before,
                    "the day before",
                  )
                : null
            }
            spark={data.eventBars}
          />
        ),
        errors && (
          <Figure
            key="review"
            value={formatCount(review)}
            label="issues to review"
            href={issuesHref}
          />
        ),
        data.logLines !== undefined && (
          <Figure
            key="logs"
            value={
              data.logLines === null ? "?" : formatCount(data.logLines.day)
            }
            label="log lines, last 24 hours"
            change={
              // Nothing on either day has nothing to compare.
              data.logLines && data.logLines.day + data.logLines.before > 0
                ? changeOf(
                    data.logLines.day,
                    data.logLines.before,
                    "the day before",
                  )
                : null
            }
            spark={data.logLines?.hours}
          />
        ),
      ].filter(Boolean);

  const trouble = (t: Trouble, status: "down" | "slow") => (
    <li key={t.monitorId} className={`flex items-start gap-3 ${ROW}`}>
      <span
        aria-hidden="true"
        className={`mt-[7px] size-2.5 shrink-0 rounded-full ${
          status === "down" ? "bg-fail ring-fail-tint ring-[3px]" : "bg-slow"
        }`}
      />
      <div className="min-w-0 flex-1">
        <Link
          href={`/app/${t.pageId}/monitors`}
          className="text-[15.5px] font-medium break-words hover:underline"
        >
          {t.name} is {status}
        </Link>
        <p className="text-muted text-[13.5px]">
          Monitor on {pageName.get(t.pageId)}, since{" "}
          <LocalTime ts={t.since} style="clock" now={now} />.
        </p>
      </div>
      <span className="font-display shrink-0 text-[1.3rem] leading-tight font-medium tabular-nums">
        {formatDuration(now - t.since)}
      </span>
    </li>
  );

  const alertItem = (a: AlertRow) => (
    <li key={a.id} className={`flex items-start gap-3 ${ROW}`}>
      <span
        aria-hidden="true"
        className={`mt-[7px] size-2.5 shrink-0 rounded-full ${
          a.status !== "triggered"
            ? "bg-rule-strong"
            : a.severity === "critical"
              ? "bg-fail ring-fail-tint ring-[3px]"
              : "bg-timeout"
        }`}
      />
      <div className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <Link
            href={`/app/${a.pageId}/alerts/${a.id}`}
            className="text-[15.5px] font-medium break-words hover:underline"
          >
            #{a.number} {a.summary}
          </Link>
          <SeverityChip severity={a.severity} />
        </span>
      </div>
      <span className="font-display shrink-0 text-[1.3rem] leading-tight font-medium tabular-nums">
        {formatDuration(now - a.createdAt)}
        <span className="sr-only"> open</span>
      </span>
    </li>
  );
  const unacknowledged = data.alerts.filter((a) => a.status === "triggered");
  const taken = data.alerts.filter((a) => a.status !== "triggered");

  return (
    <>
      <PageHeader
        crumbs={
          all.length > 1 ? [{ href: "/app/projects", label: "Projects" }] : []
        }
        title={
          <span className="flex items-center gap-3">
            <AppMark mark={marks.ofProject(project)} size="xl" />
            <span className="min-w-0 break-words">{project.name}</span>
          </span>
        }
      />
      {kept && (
        <p role="status" className="mb-4 text-[14.5px]">
          {ON_CALL_ALERTS_KEEP}
        </p>
      )}
      {sentence && (
        <p className="text-[15px] leading-relaxed break-words">{sentence}</p>
      )}
      {figures.length > 0 && (
        <Figures className={sentence ? "mt-4" : ""}>{figures}</Figures>
      )}
      <div
        className={`grid grid-cols-[minmax(0,1fr)] gap-x-10 gap-y-10 xl:grid-cols-[minmax(0,1fr)_20rem] ${sentence || figures.length > 0 ? "mt-9" : ""}`}
      >
        <div className="min-w-0 space-y-10">
          <SheetSection
            title="Needs you"
            // A project with no status page is paged through its own
            // on-call: where it is set up, beside what it paged about.
            action={
              held.onCallPageId && (
                <Link href={onCallSettingsPath(project.id)} className="link">
                  On-call settings
                </Link>
              )
            }
          >
            {down.length + slow.length + review + data.alerts.length === 0 ? (
              <p className={`text-[14.5px] ${ROW}`}>Nothing needs you.</p>
            ) : (
              <ul className={LIST}>
                {down.map((t) => trouble(t, "down"))}
                {unacknowledged.map(alertItem)}
                {slow.map((t) => trouble(t, "slow"))}
                {review > 0 && (
                  <li className={`flex items-start gap-3 ${ROW}`}>
                    <span
                      aria-hidden="true"
                      className="bg-brand mt-[7px] size-2.5 shrink-0 rounded-full"
                    />
                    <Link
                      href={issuesHref}
                      className="text-[15.5px] font-medium hover:underline"
                    >
                      {pluralize(review, "issue")} to review
                    </Link>
                  </li>
                )}
                {taken.map(alertItem)}
              </ul>
            )}
          </SheetSection>

          {only && lead && lead.listed.length > 0 && (
            <SheetSection title="Incidents and maintenance">
              <ul className={LIST}>
                {lead.listed.map((i) => (
                  <IncidentRow key={i.id} view={i} pageId={only.id} now={now} />
                ))}
              </ul>
            </SheetSection>
          )}

          {errors &&
            (apps.length === 0 ? (
              <SheetSection title="Apps" bare>
                <EmptyState
                  action={
                    manager && (
                      <Link
                        href={`/app/apps/new?project=${project.id}`}
                        className="btn-secondary btn-sm"
                      >
                        New app
                      </Link>
                    )
                  }
                >
                  No apps yet.
                </EmptyState>
              </SheetSection>
            ) : (
              <SheetSection
                title="Apps"
                action={
                  manager && (
                    <Link
                      href={`/app/apps/new?project=${project.id}`}
                      className="link"
                    >
                      New app
                    </Link>
                  )
                }
                note={
                  errorsOff()
                    ? ERRORS_OFF_LINE
                    : data.errors === null
                      ? "Events are not available right now."
                      : "Events and users, last 14 days."
                }
              >
                <AppRows
                  apps={apps}
                  marks={marks}
                  projectId={project.id}
                  chart={data.chart}
                  now={now}
                />
              </SheetSection>
            ))}

          {pages.length === 0 ? (
            <SheetSection title="Status pages" bare>
              <EmptyState
                action={
                  <Link
                    href={`/app/new?project=${project.id}`}
                    className="btn-secondary btn-sm"
                  >
                    Add a status page
                  </Link>
                }
              >
                No status page.
              </EmptyState>
            </SheetSection>
          ) : (
            <SheetSection
              title="Status pages"
              action={
                <Link href={`/app/new?project=${project.id}`} className="link">
                  Add a status page
                </Link>
              }
              note={data.checks.total > 0 && "Checks passed, last 24 hours."}
            >
              <ul className={LIST}>
                {pages.map((p) => {
                  const monitors = shell.counted.filter(
                    (m) => m.pageId === p.id,
                  );
                  const up = monitors.filter((m) => m.status === "up").length;
                  const base = `/app/${p.id}`;
                  const url = address.get(p.id) ?? "";
                  const day = data.pageChecks.get(p.id);
                  return (
                    <PageRow
                      key={p.id}
                      label={`${p.name}, status page`}
                      address={url}
                      items={[
                        { label: "Open", href: base },
                        { label: "Monitors", href: `${base}/monitors` },
                        { label: "Incidents", href: `${base}/incidents` },
                        { label: "Settings", href: `${base}/settings` },
                        { separator: true },
                        {
                          label: "Open the public page",
                          href: url,
                          external: true,
                        },
                      ]}
                      className={`sheet-row flex flex-wrap items-center gap-x-4 gap-y-1 ${ROW}`}
                    >
                      <div className="flex min-w-0 flex-1 basis-[14rem] items-start gap-2.5">
                        <StateDot state={p.state} className="mt-[6px]" />
                        <div className="min-w-0">
                          <Link
                            href={`/app/${p.id}`}
                            className="font-medium break-words underline-offset-4 hover:underline"
                          >
                            {p.name}
                          </Link>
                          <p className="text-muted text-[13.5px]">
                            {stateWords(p.state)}
                            {monitors.length > 0 &&
                              `, ${formatCount(up)} of ${pluralize(monitors.length, "monitor")} up`}
                          </p>
                        </div>
                      </div>
                      {day && day.total > 0 && (
                        <p className="font-display shrink-0 text-[16px] font-medium tabular-nums">
                          {formatPercent(day.up, day.total)}
                          <span className="sr-only">
                            {" "}
                            of checks passed, last 24 hours
                          </span>
                        </p>
                      )}
                      <p className="flex flex-wrap gap-x-4 gap-y-1 pl-5 text-[14px] sm:pl-0">
                        <Link href={`/app/${p.id}/monitors`} className="link">
                          Monitors
                        </Link>
                        <Link href={`/app/${p.id}/incidents`} className="link">
                          Incidents
                        </Link>
                        {url && (
                          <a
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="link"
                          >
                            Public page
                          </a>
                        )}
                      </p>
                      <RowMenuButton />
                    </PageRow>
                  );
                })}
              </ul>
            </SheetSection>
          )}
        </div>

        {/* A sheet in the column; from 1280 a rail, which is paper. */}
        <SheetSection
          title="The last 24 hours"
          bare
          className="min-w-0"
          note={data.eventsCut && `The ${PROJECT_EVENTS} newest are shown.`}
        >
          <div className="sheet p-4 lg:px-5 xl:rounded-none xl:border-0 xl:bg-transparent xl:p-0 xl:shadow-none">
            {data.events.length === 0 ? (
              <p className="xl:text-muted text-[14.5px]">Nothing happened.</p>
            ) : (
              <DayTimeline events={data.events} now={now} className="" />
            )}
          </div>
        </SheetSection>
      </div>
    </>
  );
}
