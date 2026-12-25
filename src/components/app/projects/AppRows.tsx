import Link from "next/link";
import { AppMark } from "@/components/app/AppMark";
import { SeriesChart } from "@/components/app/charts/SeriesChart";
import { ContextRow, RowMenuButton } from "@/components/app/Menu";
import { PlatformMark } from "@/components/app/PlatformMark";
import { platformOf } from "@/lib/apps";
import { formatCount } from "@/lib/format";
import type { ProjectApp } from "@/lib/project-overview";
import type { Marker } from "@/lib/projects";
import { projectPath } from "@/lib/scope";

/** A number of a row with what it counts over it; "?" when it was not read. */
function Stat({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="text-right">
      <dt className="text-muted text-[12px] whitespace-nowrap">{label}</dt>
      <dd className="font-display text-[18px] leading-tight font-medium tabular-nums">
        {value === null ? "?" : formatCount(value)}
      </dd>
    </div>
  );
}

/**
 * A project's apps, one a row: its mark and name, its platform and newest
 * release, its events by level over the chart's time, and its events,
 * users and open issues. The name opens the app. The list goes on a
 * sheet, which the caller draws; the three parts sit side by side where
 * the sheet is wide enough for them, whatever the screen is.
 */
export function AppRows({
  apps,
  marks,
  projectId,
  chart,
  now,
}: {
  apps: ProjectApp[];
  marks: Marker;
  projectId: string;
  /** The time the charts and the events and users cover. */
  chart: { from: number; to: number };
  now: number;
}) {
  return (
    <ul className="sheet-list @container">
      {apps.map(({ app: a, read, open, release }) => {
        // An app that never sent an event has none, without asking.
        const none = a.firstEventAt === null;
        return (
          <ContextRow
            key={a.id}
            as="li"
            items={[
              { label: "Open", href: `/app/apps/${a.id}` },
              {
                label: "Its issues",
                href: `${projectPath(projectId, "issues")}?apps=${a.id}`,
              },
            ]}
            label={`${a.name}, app`}
            className="sheet-row grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-2 px-4 py-3 lg:px-5 @2xl:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] @2xl:items-center"
          >
            <div className="flex min-w-0 items-start gap-2.5">
              <AppMark mark={marks.ofApp(a)} className="mt-0.5 shrink-0" />
              <div className="min-w-0">
                <Link
                  href={`/app/apps/${a.id}`}
                  className="font-medium break-words underline-offset-4 hover:underline"
                >
                  {a.name}
                </Link>
                <p className="text-muted text-[13.5px] break-words">
                  {a.platform ? (
                    <>
                      <PlatformMark platform={a.platform} className="mr-1.5" />
                      {platformOf(a.platform)?.name ?? a.platform}
                    </>
                  ) : (
                    "No platform"
                  )}
                </p>
                {release && (
                  <p
                    className="text-muted truncate text-[13.5px]"
                    title={release}
                  >
                    Release{" "}
                    <span className="font-mono text-[12.5px]">{release}</span>
                  </p>
                )}
              </div>
            </div>
            <div className="relative min-w-0">
              {read ? (
                <SeriesChart
                  compact
                  series={read.levels.series}
                  from={chart.from}
                  to={chart.to}
                  bucketMs={read.levels.bucketMs}
                  now={now}
                  height={40}
                  title={`${a.name}, events by level, last 14 days`}
                />
              ) : (
                <div className="hidden h-10 @2xl:block" />
              )}
            </div>
            <div className="flex items-center justify-between gap-5">
              <dl className="flex gap-5">
                <Stat
                  label="Events"
                  value={read ? read.levels.total : none ? 0 : null}
                />
                <Stat
                  label="Users"
                  value={read ? read.users : none ? 0 : null}
                />
                <Stat label="Open issues" value={open} />
              </dl>
              <RowMenuButton />
            </div>
          </ContextRow>
        );
      })}
    </ul>
  );
}
