import { serverLimits } from "@/lib/server-limits";
import type { Metadata } from "next";
import Link from "next/link";
import { and, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { getDrizzle, getSqlite } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import { checkNowFromMenu } from "@/app/app/[pageId]/monitors/actions";
import { AlertStep } from "@/components/app/AlertStep";
import { CheckNowButton } from "@/components/app/CheckNowButton";
import { IncidentRow } from "@/components/app/IncidentRows";
import type { MenuItem } from "@/components/app/Menu";
import {
  MonitorCells,
  rowMeta,
  monitorRank,
  rowWords,
} from "@/components/app/MonitorRowParts";
import { MonitorRows, type MonitorRowData } from "@/components/app/MonitorRows";
import { SetupSteps } from "@/components/app/SetupSteps";
import { ShareStep } from "@/components/app/ShareStep";
import { SheetSection } from "@/components/app/Sheet";
import { LocalTime } from "@/components/LocalTime";
import { CheckStrip } from "@/components/status/CheckStrip";
import { FailureList } from "@/components/status/FailureList";
import type { MonitorView } from "@/components/status/MonitorSection";
import { RangeSwitch } from "@/components/status/RangeSwitch";
import { RegionCharts } from "@/components/status/RegionCharts";
import { RegionLines, regionLines } from "@/components/status/RegionLines";
import {
  barIncidentsFor,
  LocationKeys,
  locationOrder,
} from "@/components/status/StatusPageView";
import {
  KIND_NAMES,
  pageDestinations,
  pageTicked,
} from "@/lib/alert-destinations";
import type { AlertDestination } from "@/lib/alerts";
import { packBuckets } from "@/lib/buckets";
import { budgetTotals } from "@/lib/budget";
import { pageMonitors } from "@/lib/dashboard-data";
import { listDeliveries } from "@/lib/deliveries";
import { listDeploys } from "@/lib/deploys";
import { joinPlaces } from "@/lib/format";
import { currentIncidents } from "@/lib/incidents";
import { activeMonitorsByUser } from "@/lib/limits";
import { unlinedLocations } from "@/lib/location-legend";
import { monitorRoom } from "@/lib/monitor-ops";
import { pageLead } from "@/lib/page-lead";
import { LATENCY_TYPES } from "@/lib/monitor-types";
import { pageUrl } from "@/lib/pages";
import { clampRange, parseRange, RANGES, rangesWithin } from "@/lib/ranges";
import { requireTeam } from "@/lib/session";
import { statedByMonitor } from "@/lib/stated";
import { monitorView, pageDeploys, stripIncidents } from "@/lib/status-data";

export const dynamic = "force-dynamic";

const DAY_MS = 24 * 60 * 60 * 1000;

/** "owner@acme.test and Slack #ops in Acme", or null while alerts are off or go nowhere. */
function alertsTo(destinations: AlertDestination[] | null): string | null {
  if (!destinations || destinations.length === 0) return null;
  return joinPlaces(
    destinations.map((d) =>
      d.kind === "email"
        ? d.to
        : `${KIND_NAMES[d.kind]} ${d.name ?? ""}`.trim(),
    ),
  );
}

export async function generateMetadata(
  props: PageProps<"/app/[pageId]">,
): Promise<Metadata> {
  const [{ pageId }, { team }] = await Promise.all([
    props.params,
    requireTeam(),
  ]);
  const page = getDrizzle()
    .select({ name: statusPage.name })
    .from(statusPage)
    .where(
      and(
        eq(statusPage.id, pageId),
        eq(statusPage.userId, team.id),
        visiblePage,
      ),
    )
    .get();
  return {
    title:
      page?.name === "StatOSS"
        ? { absolute: "StatOSS" }
        : (page?.name ?? "Status page"),
  };
}

/** One of the four readouts across the top, a cell of their sheet. */
function Gauge({
  value,
  label,
  tone = "",
}: {
  value: ReactNode;
  label: string;
  tone?: string;
}) {
  return (
    <div className="border-rule border-l px-4 py-4 first:border-l-0 sm:px-5 max-sm:[&:nth-child(3)]:border-t max-sm:[&:nth-child(3)]:border-l-0 max-sm:[&:nth-child(4)]:border-t">
      <div
        className={`font-display text-[2.1rem] leading-none font-medium tabular-nums ${tone}`}
      >
        {value}
      </div>
      <p className="text-muted mt-1.5 text-[13px] leading-snug">{label}</p>
    </div>
  );
}

const dash = <span className="text-muted">&ndash;</span>;

export default async function Overview(props: PageProps<"/app/[pageId]">) {
  const [{ pageId }, searchParams, { team }] = await Promise.all([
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
  const limits = serverLimits();
  const range = clampRange(parseRange(searchParams.range), limits.historyDays);
  const opened =
    typeof searchParams.open === "string" ? searchParams.open : null;
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const pageMonitorRows = pageMonitors(page.id);
  const deploys = pageDeploys(page.id, range, now);
  const monitors = pageMonitorRows.map((m) =>
    monitorView(
      m,
      range,
      now,
      deploys,
      true,
      true,
      limits.intervalSeconds,
      page.latencyLocations,
    ),
  );
  const locations = locationOrder(monitors);
  const unlined = unlinedLocations(monitors);
  const recentDeploys = listDeploys(getDrizzle(), page.id, 3);
  const url = pageUrl(page);
  const base = `/app/${page.id}`;
  // The monitors the limits leave checked; the rest are paused and cannot be run.
  // A page past the limits has no entry at all.
  const active = activeMonitorsByUser(getDrizzle(), team.id, limits).get(
    page.id,
  );

  if (monitors.length === 0) {
    return (
      <div className="panel p-8">
        <SetupSteps current={2} />
        {active ? (
          <>
            <h2 className="mt-4 text-[20px] font-medium">
              Add the first monitor
            </h2>
            <Link
              href={`${base}/monitors?setup=1`}
              className="btn-primary mt-6"
            >
              Add a monitor
            </Link>
          </>
        ) : (
          <>
            <h2 className="mt-4 text-[20px] font-medium">
              Paused by the server&apos;s limits
            </h2>
          </>
        )}
      </div>
    );
  }

  // Components are always active and take no slot.
  const isPaused = (m: MonitorView) =>
    m.type !== "component" && !active?.has(m.id);
  const open = currentIncidents(getDrizzle(), page.id, now);
  // The list names internal incidents too; the states above stay public.
  const listed = currentIncidents(getDrizzle(), page.id, now, undefined, true);
  const stated = statedByMonitor(
    open,
    monitors.map((m) => m.id),
    now,
  );
  const barIncidents = stripIncidents(page.id, range, now);
  // The sentence and the four figures; a vendor's trouble shows on its row,
  // and the sentence leaves out what is not checked.
  const lead = pageLead({
    monitors,
    isPaused,
    vendorsCount: page.vendorsCount,
    open,
    past30: budgetTotals(
      getSqlite(),
      pageMonitorRows.map((m) => m.id),
      now,
    ),
    uptimeTarget: page.uptimeTarget,
  });
  // The share step shows until the address is copied, or for a day at most;
  // after that the header has the address.
  const newPage =
    page.setupDoneAt === null && now - page.createdAt.getTime() < DAY_MS;
  // Then the alerts step, until a test alert gets through or it is closed;
  // a page older than a week has had its chance.
  const testSentAt =
    listDeliveries(getDrizzle(), page.id, "alert", 100).find(
      (d) => d.event === "test" && d.status === "sent",
    )?.createdAt ?? null;
  const alertStep =
    !newPage &&
    page.alertStepDoneAt === null &&
    testSentAt === null &&
    now - page.createdAt.getTime() < 7 * DAY_MS;
  const lastCheckAt = alertStep
    ? (monitors
        .map((m) => m.lastCheckedAt)
        .filter((t): t is number => t !== null)
        .sort((a, b) => b - a)[0] ?? null)
    : null;

  // Whatever is failing comes first on the screen, then the rest in page
  // order, and the paused monitors last.
  const rank = (m: MonitorView) =>
    monitorRank(m, stated.get(m.id), now, isPaused(m));
  const ordered = [...monitors].sort((a, b) => rank(a) - rank(b));
  const longest = rangesWithin(limits.historyDays).at(-1)?.key ?? "24h";
  const checked = monitors.filter((m) => m.type !== "component").length;
  const paused = monitors.filter(isPaused).length;
  // The room the Monitors tab counts, under the page's cap and the account's;
  // none on a page past the limits.
  const room = active ? monitorRoom(getDrizzle(), page, limits) : 0;

  const rows: MonitorRowData[] = ordered.map((m) => {
    const s = stated.get(m.id);
    const state = rowWords(m, s, now, isPaused(m));
    const timed = LATENCY_TYPES.has(m.type);
    const history = m.buckets.some((b) => b.total > 0);
    const editHref = `${base}/monitors?edit=${m.id}#edit`;
    const historyHref = `${base}${longest === "24h" ? "?" : `?range=${longest}&`}open=${m.id}#m-${m.id}`;
    const checkable = m.type !== "component" && Boolean(active?.has(m.id));
    const items: MenuItem[] = [
      ...(checkable
        ? [
            {
              label: "Check now",
              action: checkNowFromMenu,
              fields: { monitorId: m.id },
            },
          ]
        : []),
      { label: "Edit", href: editHref },
      { label: "History", href: historyHref },
      ...(s?.incident
        ? [
            { separator: true } as const,
            {
              label: "Open the incident",
              href: `${base}/incidents/${s.incident.id}`,
            },
          ]
        : []),
    ];
    const incidents = barIncidentsFor(barIncidents, m.id, `${base}/incidents`);
    const regions = (m.regions ?? []).map((r) => ({
      ...r,
      down:
        (m.regionNow ?? []).find((x) => x.region === r.region)?.down ?? false,
    }));
    const detail = (
      <div className="grid gap-x-7 gap-y-4 lg:grid-cols-[minmax(0,1fr)_14rem]">
        <div className="min-w-0">
          {m.vendor ? (
            <div className="text-[13.5px] leading-relaxed">
              {m.vendor.problem ? (
                <p className="text-muted">
                  Could not be read from{" "}
                  <a href={m.vendor.url} rel="noreferrer" className="link">
                    {m.vendor.name}
                  </a>
                  .
                </p>
              ) : m.vendor.incidents.length === 0 ? (
                <p className="text-muted">
                  As reported on{" "}
                  <a href={m.vendor.url} rel="noreferrer" className="link">
                    {m.vendor.name}
                  </a>
                  .
                </p>
              ) : (
                m.vendor.incidents.map((i) => (
                  <p key={i.url + i.name}>
                    {m.vendor?.name} reports:{" "}
                    <a href={i.url} rel="noreferrer" className="link">
                      {i.name}
                    </a>
                  </p>
                ))
              )}
            </div>
          ) : m.type === "component" ? (
            history ? (
              <CheckStrip
                buckets={packBuckets(m.buckets)}
                range={range}
                summary={m.summary}
                name={m.name}
                now={now}
                timed={false}
                states
                incidents={incidents}
              />
            ) : (
              <p className="text-muted text-[13.5px]">
                Set by hand on the Monitors tab. Its history draws here once it
                has one.
              </p>
            )
          ) : (
            <>
              <CheckStrip
                buckets={packBuckets(m.buckets)}
                range={range}
                summary={m.summary}
                name={m.name}
                now={now}
                slowThresholdMs={m.slowThresholdMs}
                markers={m.deploys ?? []}
                lines={m.lines ?? []}
                lineOrder={locations}
                lanes={(m.regions ?? []).map((r) => ({
                  name: r.name,
                  short: r.short,
                  up: r.up,
                  down: r.down,
                  outage: r.outage,
                }))}
                speedFrom={m.speedFrom ?? []}
                detail={{ url: `${base}/checks`, monitorId: m.id }}
                timed={timed}
                incidents={incidents}
              />
              {timed && regions.length > 1 && (
                <RegionCharts regions={m.regions ?? []} />
              )}
              <FailureList
                runs={m.runs}
                now={now}
                seenFrom
                down={m.status === "down"}
                listedFrom={
                  m.runsFrom != null &&
                  m.buckets.some(
                    (b) =>
                      b.total > b.up &&
                      b.ts < (m.runsFrom ?? 0) - 60 * 60 * 1000,
                  )
                    ? m.runsFrom
                    : null
                }
              />
            </>
          )}
        </div>
        <div className="min-w-0">
          {regions.length > 1 && (
            <ul className="space-y-2 text-[13.5px]">
              {regions.map((r) => (
                <li
                  key={r.region}
                  className="grid grid-cols-[12px_minmax(0,1fr)_auto] items-start gap-x-2"
                >
                  <span
                    aria-hidden="true"
                    className={`mt-1.5 size-2 rounded-full ${r.down ? "bg-fail" : "bg-up"}`}
                  />
                  <span className="min-w-0">
                    {r.name}
                    <span className="text-muted block text-[12px] leading-snug">
                      {r.places.map((p) => p.split(",")[0]).join(", ")}
                    </span>
                  </span>
                  <span className={r.down ? "text-fail" : "text-muted"}>
                    {r.down ? "Down" : "Up"}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div
            className={`flex flex-wrap items-center gap-1.5 ${regions.length > 1 ? "mt-4" : "lg:mt-1"}`}
          >
            {checkable && <CheckNowButton monitorId={m.id} />}
            <Link href={editHref} className="btn-secondary btn-sm">
              Edit
            </Link>
            <Link href={historyHref} className="btn-ghost btn-sm">
              History
            </Link>
            {s?.incident && (
              <Link
                href={`${base}/incidents/${s.incident.id}`}
                className="btn-ghost btn-sm text-fail"
              >
                Incident open
              </Link>
            )}
          </div>
        </div>
      </div>
    );
    return {
      id: m.id,
      label: `${m.name}, ${isPaused(m) ? "paused" : m.status}`,
      open: state.trouble || opened === m.id,
      items,
      dot: state.dot,
      name: m.name,
      meta: rowMeta(m),
      state: state.words,
      stateTone: state.tone,
      cells: <MonitorCells m={m} state={state} />,
      detail,
    };
  });

  return (
    <>
      <p className="text-[15px] leading-relaxed">{lead.sentence}</p>

      <div className="sheet mt-4 mb-9 grid grid-cols-2 sm:grid-cols-4">
        {lead.figures.map((f) => (
          <Gauge
            key={f.key}
            value={f.value ?? dash}
            label={f.label}
            tone={f.tone}
          />
        ))}
      </div>

      {newPage && <ShareStep pageId={page.id} url={url} />}
      {alertStep && (
        <AlertStep
          pageId={page.id}
          now={now}
          lastCheckAt={lastCheckAt}
          intervalSeconds={limits.intervalSeconds}
          alertsEnabled={page.alertsEnabled}
          alertsTo={alertsTo(
            pageDestinations(
              page,
              team.ownerEmail,
              pageTicked(getDrizzle(), page.id),
            ),
          )}
          testSentAt={testSentAt}
        />
      )}

      {listed.length > 0 && (
        <SheetSection title="Incidents and maintenance" className="mt-8">
          <ul className="sheet-list">
            {listed.map((i) => (
              <IncidentRow key={i.id} view={i} pageId={page.id} now={now} />
            ))}
          </ul>
        </SheetSection>
      )}

      <RegionLines lines={regionLines(monitors)} now={now} />

      <section className="mt-9">
        <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-3">
          <h2 className="display-sm text-[1.25rem]">Monitors</h2>
          {recentDeploys.length > 0 && (
            <p className="text-muted text-[13px] max-sm:hidden">
              Deploys:{" "}
              {recentDeploys.map((d, n) => (
                <span key={d.id}>
                  {n > 0 ? ", " : ""}
                  {d.url ? (
                    <a
                      href={d.url}
                      target="_blank"
                      rel="noreferrer"
                      className="link"
                    >
                      {d.version}
                    </a>
                  ) : (
                    <span className="text-ink">{d.version}</span>
                  )}{" "}
                  <LocalTime ts={d.ts} style="when" now={now} />
                </span>
              ))}
            </p>
          )}
          <div className="ml-auto">
            <RangeSwitch
              current={range}
              basePath={base}
              maxDays={limits.historyDays}
            />
          </div>
        </div>
        {/* The sheet's table sets the head, the hairlines and each row's sides. */}
        {/* The strip and the median show where the sheet itself has room for them. */}
        <div className="sheet @container">
          <table className="sheet-table">
            <thead>
              <tr>
                <th scope="col">Monitor</th>
                <th scope="col" className="hidden !px-3 @3xl:table-cell">
                  Last {RANGES[range].label}
                </th>
                <th scope="col" className="!px-3 !text-right">
                  Passed
                </th>
                <th
                  scope="col"
                  className="hidden !px-3 !text-right @3xl:table-cell"
                >
                  Median
                </th>
                <th
                  scope="col"
                  className="hidden !px-3 !text-right sm:table-cell"
                >
                  State
                </th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <MonitorRows rows={rows} columns={6} />
            </tbody>
          </table>
        </div>
        <div className="text-muted mt-3 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 text-[13px]">
          <p>
            {checked - paused} of {limits.monitorsPerPage} monitors on this
            page.
            {paused > 0 && ` ${paused} paused by the server's limits.`}{" "}
            {room > 0 ? (
              <Link href={`${base}/monitors`} className="link">
                Add a monitor
              </Link>
            ) : (
              false
            )}
          </p>
          {(locations.length > 0 || unlined.upOnly.length > 0) && (
            <p className="flex flex-wrap items-center gap-x-4 gap-y-1 leading-snug">
              <LocationKeys locations={locations} unlined={unlined} />
            </p>
          )}
        </div>
      </section>
    </>
  );
}
