import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { actOnAlertFromMenu } from "./[pageId]/alerts/actions";
import { AlertActions } from "@/components/app/AlertForms";
import { AppMark, AppTag } from "@/components/app/AppMark";
import { SeverityChip } from "@/components/app/AlertList";
import { changeOf, Figure, Figures } from "@/components/app/charts/Figure";
import { LevelMark } from "@/components/app/LevelMark";
import {
  ContextRow,
  MenuButton,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { PageHeader } from "@/components/app/PageHeader";
import { DayTimeline } from "@/components/app/projects/DayTimeline";
import { LocalTime } from "@/components/LocalTime";
import { getDrizzle } from "@/db";
import { app } from "@/db/schema";
import { eq } from "drizzle-orm";
import { formatCount, formatDuration, formatPercent } from "@/lib/format";
import {
  groupNeeds,
  nowOf,
  type Need,
  type NeedAlert,
  type NeedIssue,
  type NeedMonitor,
} from "@/lib/now";
import { projectOverview, shareChange } from "@/lib/project-overview";
import { projectPath } from "@/lib/scope";
import { requireTeam } from "@/lib/session";
import { restWords, shellFor } from "@/lib/shell";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Now" };

const DOT = {
  fail: "bg-fail ring-fail-tint ring-[3px]",
  failQuiet: "bg-fail",
  slow: "bg-slow",
  timeout: "bg-timeout",
  up: "bg-up",
  plum: "bg-brand",
  none: "bg-rule-strong",
} as const;

function Dot({ tone }: { tone: keyof typeof DOT }) {
  return (
    <span
      aria-hidden="true"
      className={`mt-[7px] size-2.5 shrink-0 rounded-full ${DOT[tone]}`}
    />
  );
}

/** The figure at a row's right: how long, or how many. */
function Readout({ value, unit }: { value: string; unit: string }) {
  return (
    <div className="shrink-0 text-right">
      <div className="font-display text-[1.55rem] leading-none font-medium tabular-nums">
        {value}
      </div>
      <div className="text-muted mt-1 text-[12px]">{unit}</div>
    </div>
  );
}

function Row({
  dot,
  title,
  meta,
  actions,
  readout,
  menu,
  label,
}: {
  dot: ReactNode;
  title: ReactNode;
  meta: ReactNode;
  actions?: ReactNode;
  readout: ReactNode;
  menu: MenuItem[];
  label: string;
}) {
  return (
    <ContextRow
      as="li"
      items={menu}
      label={label}
      className="data-[menu-open=true]:bg-surface-hover flex gap-3 px-4 py-4 lg:px-5"
    >
      {dot}
      <div className="min-w-0 flex-1">
        <div className="text-[15.5px] font-medium break-words">{title}</div>
        <div className="text-muted mt-0.5 space-y-0.5 text-[13.5px] leading-snug">
          {meta}
        </div>
        {actions && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {actions}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-start gap-1">
        {readout}
        <RowMenuButton />
      </div>
    </ContextRow>
  );
}

function alertMenu(row: NeedAlert["row"]): MenuItem[] {
  const act = (label: string, value: string): MenuItem => ({
    label,
    action: actOnAlertFromMenu,
    fields: { alertId: row.id, act: value },
  });
  return [
    { label: "Open the alert", href: `/app/${row.pageId}/alerts/${row.id}` },
    { separator: true },
    ...(row.status === "triggered" ? [act("Acknowledge", "acknowledge")] : []),
    act("Resolve", "resolve"),
    act("Snooze 1 h", "snooze-60"),
    act("Snooze 4 h", "snooze-240"),
    act("Snooze 24 h", "snooze-1440"),
  ];
}

function MonitorRow({ m, now }: { m: NeedMonitor; now: number }) {
  const down = m.status === "down";
  const menu: MenuItem[] = [
    { label: "Open the page", href: `/app/${m.pageId}` },
    { label: "Monitors", href: `/app/${m.pageId}/monitors` },
    m.incident
      ? {
          label: "Open the incident",
          href: `/app/${m.pageId}/incidents/${m.incident.id}`,
        }
      : { label: "Post an incident", href: `/app/${m.pageId}/incidents` },
    ...(m.alert ? [{ separator: true } as const, ...alertMenu(m.alert)] : []),
  ];
  return (
    <Row
      label={`${m.name}, ${m.status}`}
      menu={menu}
      dot={<Dot tone={down ? "fail" : "slow"} />}
      title={
        <Link href={`/app/${m.pageId}`} className="hover:underline">
          {m.name} is {down ? "down" : "slow"}
        </Link>
      }
      meta={
        <>
          <p>
            Monitor on {m.pageName}.{m.reading && <> {m.reading}</>} since{" "}
            <LocalTime ts={m.since} style="clock" now={now} />.
          </p>
          {(m.alert || m.incident) && (
            <p>
              {m.alert && (
                <>
                  Alert #{m.alert.number}{" "}
                  {m.alert.status === "triggered"
                    ? "is not acknowledged."
                    : `acknowledged${m.alert.acknowledgedBy ? ` by ${m.alert.acknowledgedBy}` : ""}.`}{" "}
                </>
              )}
              {m.incident && (
                <>Incident posted, {m.incident.status.toLowerCase()}.</>
              )}
            </p>
          )}
        </>
      }
      actions={
        <>
          {m.alert && (
            <AlertActions
              alertId={m.alert.id}
              status={m.alert.status}
              snoozed={m.alert.snoozed}
              quiet
            />
          )}
          {m.incident ? (
            <Link
              href={`/app/${m.pageId}/incidents/${m.incident.id}`}
              className="btn-secondary btn-sm"
            >
              Post an update
            </Link>
          ) : (
            down && (
              <Link
                href={`/app/${m.pageId}/incidents`}
                className="btn-secondary btn-sm"
              >
                Post an incident
              </Link>
            )
          )}
        </>
      }
      readout={
        <Readout value={formatDuration(now - m.since)} unit={m.status} />
      }
    />
  );
}

function AlertRowNow({ a, now }: { a: NeedAlert; now: number }) {
  const { row } = a;
  return (
    <Row
      label={`Alert #${row.number}`}
      menu={alertMenu(row)}
      dot={
        <Dot
          tone={
            row.status !== "triggered"
              ? "none"
              : row.severity === "critical"
                ? "fail"
                : "timeout"
          }
        />
      }
      title={
        <span className="flex flex-wrap items-center gap-2">
          <Link
            href={`/app/${row.pageId}/alerts/${row.id}`}
            className="hover:underline"
          >
            #{row.number} {row.summary}
          </Link>
          <SeverityChip severity={row.severity} />
        </span>
      }
      meta={
        <p>
          From {row.from} on {a.pageName}, opened{" "}
          <LocalTime ts={row.createdAt} style="clock" now={now} />.
          {row.status === "acknowledged" &&
            ` Acknowledged${row.acknowledgedBy ? ` by ${row.acknowledgedBy}` : ""}.`}
        </p>
      }
      actions={
        <AlertActions
          alertId={row.id}
          status={row.status}
          snoozed={row.snoozed}
          quiet
        />
      }
      readout={
        <Readout value={formatDuration(now - row.createdAt)} unit="open" />
      }
    />
  );
}

function IssueRow({ i, now }: { i: NeedIssue; now: number }) {
  return (
    <Row
      label={i.shortId}
      menu={[
        { label: "Open the issue", href: `/app/issues/${i.id}` },
        { label: "Open the app", href: `/app/apps/${i.appId}` },
      ]}
      dot={
        <span className="mt-[5px] flex size-2.5 shrink-0 items-center justify-center">
          <LevelMark
            like={i.level.like}
            color={i.level.color}
            label={i.level.label}
          />
        </span>
      }
      title={
        <Link href={`/app/issues/${i.id}`} className="hover:underline">
          {i.title}
        </Link>
      }
      meta={
        <p>
          <Link
            href={`/app/apps/${i.appId}`}
            className="text-ink hover:text-brand mr-2 font-medium"
          >
            <AppTag mark={i.appMark} name={i.appName} size="sm" />
          </Link>
          {i.regressed ? "Came back" : "New"}
          {i.release ? ` in ${i.release}` : ""},{" "}
          <LocalTime ts={i.since} style="clock" now={now} />.{" "}
          <code className="text-ink font-mono text-[12.5px]">{i.shortId}</code>
          {i.culprit && (
            <>
              {" "}
              in{" "}
              <code className="font-mono text-[12.5px] break-all">
                {i.culprit}
              </code>
            </>
          )}
        </p>
      }
      readout={<Readout value={formatCount(i.timesSeen)} unit="events" />}
    />
  );
}

function NeedRow({ need, now }: { need: Need; now: number }) {
  if (need.kind === "monitor") return <MonitorRow m={need} now={now} />;
  if (need.kind === "alert") return <AlertRowNow a={need} now={now} />;
  return <IssueRow i={need} now={now} />;
}

/** Needs as rows of one list, in the order given. */
function NeedList({
  needs,
  now,
  className,
}: {
  needs: Need[];
  now: number;
  className: string;
}) {
  return (
    <ul className={`sheet sheet-list ${className}`}>
      {needs.map((n) => (
        <NeedRow
          key={
            n.kind === "monitor"
              ? n.monitorId
              : n.kind === "alert"
                ? n.row.id
                : n.id
          }
          need={n}
          now={now}
        />
      ))}
    </ul>
  );
}

const PAGE_DOT = {
  down: "bg-fail",
  slow: "bg-slow",
  up: "bg-up",
  none: "bg-faint",
  paused: "ring-1 ring-inset ring-faint",
  maintenance: "ring-2 ring-inset ring-slow",
} as const;

/** Across a narrow screen, as many columns as figures. */
const FIGURE_COLS: Record<number, string> = {
  1: "sm:[&>div]:grid-cols-1",
  2: "sm:[&>div]:grid-cols-2",
  3: "sm:[&>div]:grid-cols-3",
};

/**
 * A team's only project in figures: its checks passed, its events and its
 * issues to review over the last day, each linked to where they are
 * listed. Events and issues only where it has an app.
 */
function oneFigures(
  project: { id: string; apps: string[]; review: number },
  data: Awaited<ReturnType<typeof projectOverview>>,
) {
  return [
    data.checks.total > 0 && (
      <Figure
        key="checks"
        value={formatPercent(data.checks.up, data.checks.total)}
        label="checks passed, last 24 hours"
        change={shareChange(data.checks, data.checksBefore, "the day before")}
        spark={data.checkSpark}
        sparkFitted
        href={projectPath(project.id)}
      />
    ),
    data.errors !== undefined && (
      <Figure
        key="events"
        value={data.errors === null ? "?" : formatCount(data.errors.day)}
        label="events, last 24 hours"
        change={
          // Nothing on either day has nothing to compare.
          data.errors && data.errors.day + data.errors.before > 0
            ? changeOf(data.errors.day, data.errors.before, "the day before")
            : null
        }
        spark={data.eventBars}
        href={projectPath(project.id, "explore")}
      />
    ),
    data.hasErrors && project.apps.length > 0 && (
      <Figure
        key="review"
        value={formatCount(project.review)}
        label="issues to review"
        href={`${projectPath(project.id, "issues")}?tab=review`}
      />
    ),
  ].filter(Boolean);
}

export default async function Now() {
  const { team } = await requireTeam();
  const shell = shellFor(team.id);
  const now = shell.now;
  // A fresh account has nothing to watch yet: start it on a page.
  const hasApps =
    getDrizzle()
      .select({ id: app.id })
      .from(app)
      .where(eq(app.teamId, team.id))
      .get() !== undefined;
  if (shell.projects.length === 0 && shell.pages.length === 0 && !hasApps)
    redirect("/app/new");
  const data = nowOf(team.id, shell, now);
  // Each project's day: the checks of its pages, passed of all.
  const day = new Map(data.pages.map((p) => [p.id, p]));
  const projects = shell.projects.map((p) => {
    let up = 0;
    let total = 0;
    for (const page of p.pages) {
      up += day.get(page.id)?.up ?? 0;
      total += day.get(page.id)?.total ?? 0;
    }
    return { ...p, up, total };
  });
  // Needs of several projects are laid out project by project, the one
  // with the worst first; of one project, or in a team with one, as a list.
  const several = shell.projects.length > 1;
  const blocks = groupNeeds(data.needs);
  // One project and no on-call leave the right column empty: the
  // project's figures for the day go there, each a way to its list.
  const one =
    shell.projects.length === 1 && data.onCall === null
      ? shell.projects[0]
      : null;
  const figures = one
    ? oneFigures(one, await projectOverview(team.id, one, shell, "figures"))
    : [];
  const post = shell.pages.map((p) => ({
    label: p.name,
    href: `/app/${p.id}/incidents`,
  }));

  return (
    <>
      <PageHeader
        title="Now"
        sub={<LocalTime ts={now} style="dateTime" now={now} />}
        actions={
          post.length === 1 ? (
            <Link href={post[0].href} className="btn-secondary">
              Post an incident
            </Link>
          ) : post.length > 1 ? (
            <MenuButton
              items={post}
              label="Post an incident on"
              className="btn-secondary"
            >
              Post an incident
            </MenuButton>
          ) : null
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_17.5rem]">
        <div className="min-w-0">
          <section aria-labelledby="needs">
            <h2 id="needs" className="display-sm text-[1.25rem]">
              Needs you
            </h2>
            {data.needs.length === 0 ? (
              <p className="sheet mt-3 px-4 py-3 text-[14.5px] lg:px-5">
                Nothing needs you.
                {restWords(shell.pulse)}
              </p>
            ) : several && blocks.length > 1 ? (
              <div className="mt-3 space-y-6">
                {blocks.map((b) => (
                  <div key={b.project?.id ?? ""}>
                    <h3 className="flex min-w-0 text-[15px] font-medium">
                      {b.project ? (
                        <Link
                          href={projectPath(b.project.id)}
                          className="flex min-w-0 underline-offset-4 hover:underline"
                        >
                          <AppTag
                            mark={b.project.mark}
                            name={b.project.name}
                            className="gap-2"
                          />
                        </Link>
                      ) : (
                        "No project"
                      )}
                    </h3>
                    <NeedList needs={b.needs} now={now} className="mt-2" />
                  </div>
                ))}
              </div>
            ) : (
              <NeedList needs={data.needs} now={now} className="mt-3" />
            )}
          </section>

          <section aria-labelledby="day" className="mt-10">
            <h2 id="day" className="display-sm mb-3 text-[1.25rem]">
              The last 24 hours
            </h2>
            <div className="sheet p-4 lg:px-5">
              {data.events.length === 0 ? (
                <p className="text-[14.5px]">Nothing happened.</p>
              ) : (
                <DayTimeline
                  events={data.events}
                  now={now}
                  tagged={several}
                  className=""
                />
              )}
            </div>
          </section>
        </div>

        <aside className="divide-rule space-y-7 divide-y">
          {one && figures.length > 0 && (
            <section aria-labelledby="project">
              <h2
                id="project"
                className="display-sm mb-3 flex min-w-0 text-[1.15rem]"
              >
                <Link
                  href={projectPath(one.id)}
                  className="flex min-w-0 underline-offset-4 hover:underline"
                >
                  <AppTag mark={one.mark} name={one.name} className="gap-2" />
                </Link>
              </h2>
              {/* Across under the lists on a narrow screen; down the column beside them. */}
              <Figures
                className={`${FIGURE_COLS[figures.length]} lg:[&>div]:grid-flow-row lg:[&>div]:grid-cols-1`}
              >
                {figures}
              </Figures>
            </section>
          )}
          {data.onCall !== null && (
            <section className="pb-7">
              <h2 className="display-sm mb-3 text-[1.15rem]">On call</h2>
              {data.onCall.length === 0 ? (
                <p className="text-muted text-[14px]">
                  No schedules.{" "}
                  <Link href="/app/on-call/schedules" className="link">
                    Make one
                  </Link>
                </p>
              ) : (
                <ul className="space-y-3">
                  {data.onCall.map((l) => (
                    <li key={l.scheduleId} className="text-[14px]">
                      <Link
                        href={`/app/on-call/schedules/${l.scheduleId}`}
                        className="text-muted hover:text-ink text-[12.5px]"
                      >
                        {l.schedule}
                      </Link>
                      <p className="font-semibold">
                        {l.now ? l.now.name : "Nobody"}
                      </p>
                      <p className="text-muted text-[13px]">
                        {l.now ? (
                          <>
                            until{" "}
                            <LocalTime ts={l.now.until} style="weekdayClock" />
                          </>
                        ) : (
                          "No one is on call."
                        )}
                        {l.next && (
                          <>
                            . Next: {l.next.name},{" "}
                            <LocalTime ts={l.next.at} style="weekdayClock" />
                          </>
                        )}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {/* One project is the whole dashboard: its sections are in the sidebar. */}
          {projects.length > 1 && (
            <section className={data.onCall !== null ? "pt-7" : ""}>
              <h2 className="display-sm mb-2 text-[1.15rem]">Projects</h2>
              <ul className="divide-rule divide-y">
                {projects.map((p) => (
                  <li key={p.id} className="flex items-center gap-2.5 py-2">
                    <span
                      aria-hidden="true"
                      className={`size-2.5 shrink-0 rounded-full ${PAGE_DOT[p.state]}`}
                    />
                    <AppMark mark={p.mark} />
                    <Link
                      href={`/app/projects/${p.id}`}
                      className="min-w-0 flex-1 truncate text-[14.5px] hover:underline"
                    >
                      {p.name}
                    </Link>
                    <span className="font-display text-[16px] font-medium tabular-nums">
                      {p.total > 0 && p.state !== "paused" ? (
                        formatPercent(p.up, p.total)
                      ) : (
                        <span className="text-muted font-sans text-[12.5px] font-normal">
                          {p.pages.length === 0
                            ? "no status page"
                            : p.state === "paused"
                              ? "paused"
                              : p.state === "maintenance"
                                ? "in maintenance"
                                : "no checks"}
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-muted mt-2 text-[12.5px]">
                Checks passed, last 24 hours.{" "}
                <Link href="/app/projects" className="link">
                  All projects
                </Link>
              </p>
            </section>
          )}
        </aside>
      </div>
    </>
  );
}
