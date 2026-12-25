import type { ServerLimits } from "@/lib/server-limits";
import Link from "next/link";
import { checkNowFromMenu } from "@/app/app/[pageId]/monitors/actions";
import {
  ContextRow,
  RowMenuButton,
  type MenuItem,
} from "@/components/app/Menu";
import {
  MonitorCells,
  rowMeta,
  monitorRank,
  rowWords,
} from "@/components/app/MonitorRowParts";
import type { MonitorView } from "@/components/status/MonitorSection";
import { getDrizzle } from "@/db";
import type { StatusPage } from "@/db/schema";
import { pageMonitors } from "@/lib/dashboard-data";
import { currentIncidents } from "@/lib/incidents";
import { rangesWithin } from "@/lib/ranges";
import { statedByMonitor } from "@/lib/stated";
import { monitorView } from "@/lib/status-data";

/**
 * One status page's monitors on its project's Monitors, as the page's own
 * Overview draws them over the last 24 hours: the strip, the share passed,
 * the median and the state, the troubled first and the paused ones last. A row's name opens it on the page's Overview, where its
 * chart is; its menu has what the Overview's has. Read with the Overview's
 * own functions, so the two share what is cached for the tick.
 */
export function PageMonitors({
  page,
  limits,
  active,
  now,
}: {
  page: StatusPage;
  limits: ServerLimits;
  /** The page's checked monitors; none on a page past the limits. */
  active: Set<string> | undefined;
  now: number;
}) {
  const monitors = pageMonitors(page.id).map((m) =>
    monitorView(
      m,
      "24h",
      now,
      [],
      true,
      true,
      limits.intervalSeconds,
      page.latencyLocations,
    ),
  );
  if (monitors.length === 0)
    return <p className="px-4 py-3 text-[14.5px] lg:px-5">No monitors.</p>;
  const isPaused = (m: MonitorView) =>
    m.type !== "component" && !active?.has(m.id);
  const stated = statedByMonitor(
    currentIncidents(getDrizzle(), page.id, now),
    monitors.map((m) => m.id),
    now,
  );
  const rank = (m: MonitorView) =>
    monitorRank(m, stated.get(m.id), now, isPaused(m));
  const ordered = [...monitors].sort((a, b) => rank(a) - rank(b));
  const base = `/app/${page.id}`;
  const longest = rangesWithin(limits.historyDays).at(-1)?.key ?? "24h";

  return (
    <table className="sheet-table">
      <thead>
        <tr>
          <th scope="col">Monitor</th>
          <th scope="col" className="hidden !px-3 @3xl:table-cell">
            Last 24 hours
          </th>
          {/* Each readout's head has a set width, so the columns line up from one page's sheet to the next. */}
          <th scope="col" className="!px-3 !text-right">
            <span className="block w-[4rem]">Passed</span>
          </th>
          <th scope="col" className="hidden !px-3 !text-right @3xl:table-cell">
            <span className="block w-[4.5rem]">Median</span>
          </th>
          <th scope="col" className="hidden !px-3 !text-right sm:table-cell">
            <span className="block w-[11.5rem]">State</span>
          </th>
          <th scope="col">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {ordered.map((m) => {
          const s = stated.get(m.id);
          const state = rowWords(m, s, now, isPaused(m));
          const checkable =
            m.type !== "component" && Boolean(active?.has(m.id));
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
            { label: "Edit", href: `${base}/monitors?edit=${m.id}#edit` },
            {
              label: "History",
              href: `${base}${longest === "24h" ? "?" : `?range=${longest}&`}open=${m.id}#m-${m.id}`,
            },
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
          return (
            <ContextRow
              key={m.id}
              as="tr"
              items={items}
              label={`${m.name}, ${isPaused(m) ? "paused" : m.status}`}
              className="sheet-row align-middle"
            >
              {/* Takes what the readouts leave, and wraps inside it. */}
              <td className="w-full">
                <div className="flex min-w-[8.5rem] items-start gap-2.5">
                  <span
                    aria-hidden="true"
                    className={`mt-[5px] size-2.5 shrink-0 rounded-full ${state.dot}`}
                  />
                  <span className="min-w-0">
                    <Link
                      href={`${base}?open=${m.id}#m-${m.id}`}
                      className="block text-[15px] leading-tight font-medium break-words underline-offset-4 hover:underline"
                    >
                      {m.name}
                    </Link>
                    <span className="text-muted mt-0.5 block text-[13px] leading-snug">
                      {rowMeta(m)}
                    </span>
                    <span
                      className={`mt-0.5 block text-[13px] leading-snug sm:hidden ${state.tone}`}
                    >
                      {state.words}
                    </span>
                  </span>
                </div>
              </td>
              <MonitorCells m={m} state={state} />
              <td className="w-10 !pr-2 !pl-0 text-right lg:!pr-3">
                <RowMenuButton />
              </td>
            </ContextRow>
          );
        })}
      </tbody>
    </table>
  );
}
