import { serverLimits } from "@/lib/server-limits";
import { provisionedIds } from "@/lib/config-file/marks";
import type { Metadata } from "next";
import { and, eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import Link from "next/link";
import { getDrizzle } from "@/db";
import { statusPage } from "@/db/schema";
import { visiblePage } from "@/lib/page-visibility";
import {
  archiveMonitor,
  deleteMonitor,
  moveMonitor,
  restoreMonitor,
} from "@/app/app/actions";
import { ArchivedMonitors } from "@/components/app/ArchivedMonitors";
import { AddMonitorForm } from "@/components/app/AddMonitorForm";
import { AddPanel } from "@/components/app/AddPanel";
import { AddVendorForm } from "@/components/app/AddVendorForm";
import { MonitorCard } from "@/components/app/MonitorCard";
import { MonitorsLayout } from "@/components/app/MonitorsLayout";
import { SetupSteps } from "@/components/app/SetupSteps";
import { monitorGlance, pageMonitors } from "@/lib/dashboard-data";
import { env } from "@/lib/env";
import { requireTeam } from "@/lib/session";
import { activeMonitorsByUser } from "@/lib/limits";
import {
  checkLocations,
  homePlaceRegions,
  homeRegionViews,
} from "@/lib/locations";
import { listArchivedMonitors, monitorRoom } from "@/lib/monitor-ops";
import { checkLate, describeTarget } from "@/lib/monitor-types";
import { storedVendor, vendorView } from "@/lib/vendors";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Monitors" };

export default async function Monitors(
  props: PageProps<"/app/[pageId]/monitors">,
) {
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
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const monitors = pageMonitors(page.id).map((m) =>
    monitorGlance(m, now, page.latencyLocations),
  );
  const limits = serverLimits();
  const fileMonitors = provisionedIds(getDrizzle(), "monitor");
  const locations = checkLocations();
  // Any region with a prober can hold a monitor checked from it alone.
  const pinRegions = locations;
  const homeRegions = homeRegionViews(homePlaceRegions(), page.homePlaces);
  const limit = limits.monitorsPerPage;
  // Components run no checks and take no slot.
  const checked = monitors.filter((m) => m.monitor.type !== "component").length;
  const components = monitors.length - checked;
  // Room on this page under both caps, the page's and the account's.
  const room = monitorRoom(getDrizzle(), page, limits);
  const active = activeMonitorsByUser(getDrizzle(), team.id, limits).get(
    page.id,
  );
  // Components are always active, so they are left out here too.
  const paused = monitors.filter(
    (m) => m.monitor.type !== "component" && !active?.has(m.monitor.id),
  ).length;
  // The setup guide stays until the page has something to check.
  const setup = searchParams.setup === "1" || monitors.length === 0;
  // A link that came to add a monitor (a project's Monitors) opens the panel.
  const adding = searchParams.add === "1";
  const editing =
    typeof searchParams.edit === "string" ? searchParams.edit : null;
  const groups = Array.from(
    new Set(
      monitors
        .map((m) => m.monitor.groupName?.trim() ?? "")
        .filter((g) => g !== ""),
    ),
  );
  const base = `/app/${page.id}`;

  const count = [
    checked === 1 ? "1 monitor" : `${checked} monitors`,
    components > 0
      ? components === 1
        ? "1 component"
        : `${components} components`
      : "",
    paused > 0 ? `${paused} paused by the server's limits` : "",
    `room for ${room}`,
  ]
    .filter((p) => p !== "")
    .join(", ");

  return (
    <MonitorsLayout
      startOpen={setup || adding}
      count={
        <>
          {count}
          {limits.monitors > limit
            ? ` (${limit} on a page, ${limits.monitors} for the team)`
            : ""}
          .
        </>
      }
      actions={
        <>
          <Link
            href={`${base}/monitors/import`}
            className="btn-secondary btn-sm"
          >
            Import
          </Link>
          {monitors.length > 0 && (
            <a
              href={`${base}/monitors/export`}
              className="btn-secondary btn-sm"
            >
              Export
            </a>
          )}
        </>
      }
      list={
        <>
          {setup && (
            <div className="panel mb-4 px-5 py-4">
              <SetupSteps current={2} />
              <p className="mt-3 text-[14.5px] leading-relaxed">
                Add the URLs to check, or{" "}
                <Link href={`${base}/monitors/import`} className="link">
                  import them
                </Link>
                .{" "}
                {monitors.length > 0 && (
                  <>
                    When you are done,{" "}
                    <Link href={base} className="link">
                      see the page
                    </Link>{" "}
                    and share it.
                  </>
                )}
              </p>
            </div>
          )}
          {monitors.length > 0 && (
            <div className="sheet sheet-list">
              {monitors.map((m, i) => (
                <MonitorCard
                  key={m.monitor.id}
                  glance={m}
                  now={now}
                  groups={groups}
                  heartbeatUrl={
                    m.monitor.heartbeatToken
                      ? `${env.appUrl}/api/heartbeat/${m.monitor.heartbeatToken}`
                      : null
                  }
                  locations={locations.length > 1 ? locations : null}
                  serverInterval={limits.intervalSeconds}
                  fromFile={fileMonitors.has(m.monitor.id)}
                  pinRegions={pinRegions}
                  homeRegions={homeRegions}
                  vendor={
                    m.monitor.vendorUrl
                      ? vendorView(
                          storedVendor(getDrizzle(), m.monitor.vendorUrl),
                          m.monitor.vendorUrl,
                          m.monitor.vendorComponent,
                          now,
                        )
                      : null
                  }
                  remove={deleteMonitor}
                  archive={archiveMonitor}
                  move={moveMonitor}
                  first={i === 0}
                  last={i === monitors.length - 1}
                  paused={
                    m.monitor.type !== "component" && !active?.has(m.monitor.id)
                  }
                  late={checkLate(
                    m.monitor.type,
                    m.latest?.ts ?? null,
                    limits.intervalSeconds,
                    now,
                    m.monitor.intervalSeconds,
                  )}
                  startEditing={editing === m.monitor.id}
                />
              ))}
            </div>
          )}
          <ArchivedMonitors
            rows={listArchivedMonitors(getDrizzle(), page.id).map((m) => ({
              id: m.id,
              name: m.name,
              target: describeTarget(m),
              archivedAt: m.archivedAt ?? now,
            }))}
            now={now}
            restore={restoreMonitor}
            remove={deleteMonitor}
          />
        </>
      }
      panel={
        <AddPanel
          label="What to add"
          tabs={[
            {
              key: "monitor",
              label: "Monitor",
              content: (
                <AddMonitorForm
                  pageId={page.id}
                  first={monitors.length === 0}
                  groups={groups}
                  componentsOnly={room === 0}
                  serverInterval={limits.intervalSeconds}
                  fullNote={
                    room === 0 ? (
                      <>
                        {checked >= limit
                          ? `This server allows ${limit === 1 ? "one monitor" : `${limit} monitors`} on a page.`
                          : `This server allows ${limits.monitors === 1 ? "one monitor" : `${limits.monitors} monitors`} for a team.`}{" "}
                        Components do not count.
                      </>
                    ) : null
                  }
                />
              ),
            },
            {
              key: "vendor",
              label: "Vendor status",
              content: <AddVendorForm pageId={page.id} groups={groups} />,
            },
          ]}
        />
      }
    />
  );
}
