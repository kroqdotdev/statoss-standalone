import { onCallOn } from "@/lib/on-call";
import type { Metadata } from "next";
import Link from "next/link";
import { getDrizzle } from "@/db";
import { SegmentedLinks } from "@/components/app/SegmentedLinks";
import { formatCount, formatDuration } from "@/lib/format";
import { personLoad, sourceLoad } from "@/lib/on-call-load";
import { requireTeam } from "@/lib/session";
import { OnCallHeader } from "../header";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "On-call load" };

const DAY_MS = 24 * 60 * 60_000;
const RANGES = [7, 30, 90] as const;

function hours(h: number): string {
  return h === 0 ? "0" : h < 1 ? "<1" : formatCount(Math.round(h));
}

function span(ms: number | null): string {
  return ms === null ? "-" : formatDuration(ms);
}

/** The sheet's table sets the head and each cell's sides. */
const TH_RIGHT = "!text-right";
const TD_NUM = "font-display text-right text-[15px] font-medium tabular-nums";

export default async function OnCallLoad(
  props: PageProps<"/app/on-call/load">,
) {
  const { team } = await requireTeam();
  const given = Number((await props.searchParams).days);
  const days = (RANGES as readonly number[]).includes(given) ? given : 30;
  const db = getDrizzle();
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const from = now - days * DAY_MS;
  const people = onCallOn() ? personLoad(db, team.id, from, now) : [];
  const sources = sourceLoad(db, team.id, from, now);
  return (
    <>
      <OnCallHeader teamId={team.id} />
      <SegmentedLinks
        label="Range"
        segments={RANGES.map((d) => ({
          href: `/app/on-call/load?days=${d}`,
          label: `${d} days`,
          current: d === days,
        }))}
      />
      <div className="max-w-[52rem] space-y-10">
        {onCallOn() && (
          <section className="mt-8">
            <h2 className="display-sm text-[1.25rem]">People</h2>
            <p className="text-muted mt-1 text-[14.5px]">
              Pages per person by the hour in their own zone, and their hours on
              call.
            </p>
            <div className="sheet relative mt-3 overflow-x-auto">
              <table className="sheet-table text-[14.5px] leading-snug">
                <caption className="sr-only">
                  Pages per person in the last {days} days
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Who</th>
                    <th scope="col" className={TH_RIGHT}>
                      Working
                    </th>
                    <th scope="col" className={TH_RIGHT}>
                      Evening
                    </th>
                    <th scope="col" className={TH_RIGHT}>
                      Sleeping
                    </th>
                    <th scope="col" className={TH_RIGHT}>
                      Hours on call
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {people.map((p) => (
                    <tr key={p.userId}>
                      <td>
                        <span className="block">{p.name}</span>
                        <span className="text-muted block text-[13px]">
                          {p.zone}
                        </span>
                      </td>
                      <td className={TD_NUM}>{formatCount(p.pages.working)}</td>
                      <td className={TD_NUM}>{formatCount(p.pages.evening)}</td>
                      <td
                        className={`${TD_NUM} ${p.pages.sleeping > 0 ? "text-fail" : ""}`}
                      >
                        {formatCount(p.pages.sleeping)}
                      </td>
                      <td className={TD_NUM}>{hours(p.onCallHours)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="hint mt-3">
              Working is 09:00 to 18:00 on weekdays, sleeping 23:00 to 07:00.
              Each person sets their zone under{" "}
              <Link href="/app/account/paging" className="link">
                Paging
              </Link>
              .
            </p>
          </section>
        )}

        <section className={onCallOn() ? "" : "mt-8"}>
          <h2 className="display-sm text-[1.25rem]">Sources</h2>
          <p className="text-muted mt-1 text-[14.5px]">
            Alerts per source, with the median time to acknowledge and to
            resolve.
          </p>
          {sources.length === 0 ? (
            <p className="sheet mt-3 px-4 py-3 text-[14.5px] lg:px-5">
              No alerts in the last {days} days.
            </p>
          ) : (
            <div className="sheet relative mt-3 overflow-x-auto">
              <table className="sheet-table text-[14.5px] leading-snug">
                <caption className="sr-only">
                  Alerts per source in the last {days} days
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Source</th>
                    <th scope="col" className={TH_RIGHT}>
                      Alerts
                    </th>
                    <th scope="col" className={TH_RIGHT}>
                      Acknowledged
                    </th>
                    <th scope="col" className={TH_RIGHT}>
                      To acknowledge
                    </th>
                    <th scope="col" className={TH_RIGHT}>
                      To resolve
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {sources.map((s) => (
                    <tr key={s.key}>
                      <td>
                        <span className="block">{s.name}</span>
                        <span className="text-muted block text-[13px]">
                          {s.page}
                        </span>
                      </td>
                      <td className={TD_NUM}>{formatCount(s.alerts)}</td>
                      <td className={TD_NUM}>
                        {Math.round((s.acknowledged / s.alerts) * 100)}%
                      </td>
                      <td className={TD_NUM}>{span(s.ackMedianMs)}</td>
                      <td className={TD_NUM}>{span(s.resolveMedianMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
