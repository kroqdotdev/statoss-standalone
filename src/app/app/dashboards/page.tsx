import { requireTeam } from "@/lib/session";
import { ErrorsOff, errorsOff } from "@/components/app/ErrorsOff";
import type { Metadata } from "next";
import Link from "next/link";
import { AreaFilters } from "@/components/app/AreaFilters";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import { EmptyState } from "@/components/app/EmptyState";
import { NoEventsYet } from "@/components/app/NoEventsYet";
import { AppTag } from "@/components/app/AppMark";
import { PageHeader } from "@/components/app/PageHeader";
import { SeriesChart } from "@/components/app/charts/SeriesChart";
import { getDrizzle } from "@/db";
import { LocalTime } from "@/components/LocalTime";
import { appHomePath, chartWindow, issueCounts } from "@/lib/app-dashboard";
import { DASHBOARDS_MAX, teamDashboards } from "@/lib/dashboards";
import { clickhouse } from "@/lib/clickhouse";
import { areaContext, type AreaContext } from "@/lib/filters-server";
import { canManage } from "@/lib/teams";
import { runAppLevels, type AppLevels } from "@/lib/widgets";
import { deleteDashboardFromMenu } from "./dashboard-actions";
import { projectPath } from "@/lib/scope";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Dashboards" };

/** Apps shown, the starred first. */
const MAX_APPS = 12;

/** A section's heading, on the paper above its sheet. */
function Heading({ children }: { children: React.ReactNode }) {
  return <h2 className="display-sm mb-3 text-[1.25rem]">{children}</h2>;
}

function Figure({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="text-right">
      <dt className="text-muted text-[12px]">{label}</dt>
      <dd className="font-display text-[18px] leading-tight font-medium tabular-nums">
        {value === null ? "?" : value.toLocaleString("en")}
      </dd>
    </div>
  );
}

/** One row per chosen app, each opening the app's own page. */
async function AppLines({
  context,
  manager,
}: {
  context: AreaContext;
  manager: boolean;
}) {
  if (errorsOff()) return <ErrorsOff className="mt-8" />;
  if (!context.apps.some((a) => a.firstEventAt !== null))
    return (
      <NoEventsYet
        marker={context.marker}
        manager={manager}
        apps={context.apps}
        what="Dashboards fill in"
      />
    );
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const win = chartWindow(context.filter.range, now);
  const chosen = context.apps.filter((a) => context.chosen.includes(a.id));
  const apps = chosen
    .sort(
      (a, b) =>
        Number(context.starred.has(b.id)) - Number(context.starred.has(a.id)) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, MAX_APPS);
  const ch = clickhouse();
  let failed = !ch;
  let read = new Map<string, AppLevels>();
  if (ch)
    try {
      // One statement per measure for every app together. Apps that never
      // had an event are not asked about.
      read = await runAppLevels(
        ch,
        db,
        {
          apps: apps.filter((a) => a.firstEventAt !== null),
          env: context.filter.env,
          from: win.from,
          to: win.to,
        },
        win.buckets,
      );
    } catch (err) {
      console.error("[dashboards] events not read", err);
      failed = true;
    }
  return (
    <section className="mt-8" aria-label="Apps">
      <Heading>Apps</Heading>
      {failed && (
        <p className="text-muted mb-3 text-[14.5px]">
          Events are not available right now.
        </p>
      )}
      {apps.length === 0 ? (
        <p className="text-muted text-[14.5px]">No apps in this filter.</p>
      ) : (
        <ul className="sheet sheet-list">
          {apps.map((a) => {
            const r = read.get(a.id);
            const none = a.firstEventAt === null;
            const menu: MenuItem[] = [
              { label: "Open", href: appHomePath(a.id) },
              {
                label: "Its issues",
                href: a.projectId
                  ? `${projectPath(a.projectId, "issues")}?apps=${a.id}`
                  : `/app/issues?apps=${a.id}`,
              },
            ];
            return (
              <ContextRow
                key={a.id}
                as="li"
                items={menu}
                label={`More for ${a.name}`}
                className="sheet-row grid gap-x-6 gap-y-2 px-4 py-3 md:grid-cols-[minmax(0,13rem)_minmax(0,1fr)_auto] md:items-center lg:px-5"
              >
                <Link
                  href={appHomePath(a.id)}
                  className="flex min-w-0 items-center text-[15px] font-medium underline-offset-4 hover:underline"
                >
                  <AppTag
                    mark={context.marker.ofApp(a)}
                    name={a.name}
                    className="gap-2"
                  />
                </Link>
                <div className="relative min-w-0">
                  {r ? (
                    <SeriesChart
                      compact
                      series={r.levels.series}
                      from={win.from}
                      to={win.to}
                      bucketMs={r.levels.bucketMs}
                      now={now}
                      height={40}
                      title={`${a.name}, events by level`}
                    />
                  ) : (
                    <div className="hidden h-10 md:block" />
                  )}
                </div>
                <div className="flex items-center gap-5">
                  <dl className="flex gap-5">
                    <Figure
                      label="Events"
                      value={r ? r.levels.total : none ? 0 : null}
                    />
                    <Figure
                      label="Users"
                      value={r ? r.users : none ? 0 : null}
                    />
                    <Figure
                      label="New issues"
                      value={issueCounts(db, [a], win.from).fresh}
                    />
                  </dl>
                  <RowMenuButton />
                </div>
              </ContextRow>
            );
          })}
        </ul>
      )}
      {chosen.length > apps.length && (
        <p className="text-muted mt-2 text-[13px]">
          {apps.length} of {chosen.length} apps, starred first.
        </p>
      )}
    </section>
  );
}

/** The team's own dashboards, each with its menu. */
function TeamDashboards({ teamId, now }: { teamId: string; now: number }) {
  const list = teamDashboards(getDrizzle(), teamId);
  return (
    <section>
      <Heading>Your dashboards</Heading>
      {list.length === 0 ? (
        <EmptyState
          action={
            <Link href="/app/dashboards/new" className="btn-secondary btn-sm">
              New dashboard
            </Link>
          }
        >
          No dashboards yet.
        </EmptyState>
      ) : (
        <ul className="sheet sheet-list">
          {list.map((d) => (
            <ContextRow
              key={d.id}
              as="li"
              items={[
                { label: "Open", href: `/app/dashboards/${d.id}` },
                { label: "Rename", href: `/app/dashboards/${d.id}#name` },
                { separator: true },
                {
                  label: "Remove",
                  action: deleteDashboardFromMenu,
                  fields: { dashboardId: d.id },
                  confirm: "Its widgets go with it.",
                  danger: true,
                },
              ]}
              label={`More for ${d.name}`}
              className="sheet-row flex items-center gap-3 px-4 py-3 lg:px-5"
            >
              <div className="min-w-0 flex-1">
                <Link
                  href={`/app/dashboards/${d.id}`}
                  className="block truncate text-[15px] font-medium underline-offset-4 hover:underline"
                >
                  {d.name}
                </Link>
                <p className="text-muted mt-0.5 text-[13.5px]">
                  Changed <LocalTime ts={d.updatedAt} style="when" now={now} />.
                </p>
              </div>
              <dl className="flex gap-5">
                <Figure label="Widgets" value={d.widgets} />
              </dl>
              <RowMenuButton />
            </ContextRow>
          ))}
        </ul>
      )}
    </section>
  );
}

export default async function DashboardsPage(
  props: PageProps<"/app/dashboards">,
) {
  const { session, team } = await requireTeam();
  const context = await areaContext(
    team.id,
    session.user.id,
    await props.searchParams,
  );
  const full = teamDashboards(getDrizzle(), team.id).length >= DASHBOARDS_MAX;
  return (
    <div data-page="wide">
      <PageHeader
        title="Dashboards"
        actions={
          full ? undefined : (
            <Link href="/app/dashboards/new" className="btn-primary btn-sm">
              New dashboard
            </Link>
          )
        }
      />
      <AreaFilters context={context} />
      <div className="mt-8">
        {/* eslint-disable-next-line react-hooks/purity */}
        <TeamDashboards teamId={team.id} now={Date.now()} />
      </div>
      <AppLines context={context} manager={canManage(team)} />
    </div>
  );
}
