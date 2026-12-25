import { requireTeam } from "@/lib/session";
import type { Metadata } from "next";
import { LogsSettingsForm } from "@/components/app/LogsSettingsForm";
import { FormSection } from "@/components/app/FormSection";
import { getDrizzle } from "@/db";
import { teamApps } from "@/lib/apps";
import { clickhouse } from "@/lib/clickhouse";
import { formatBytes, formatCount } from "@/lib/format";
import {
  LOGS_CAP_MIN_BYTES,
  LOGS_RETENTION_CHOICES,
  logsCapMaxBytes,
  logsSettingsOf,
} from "@/lib/logs-settings";
import { canManage } from "@/lib/teams";
import { todayBytes, usageByApp, USAGE_DAYS, type AppUsage } from "./usage";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Logs" };

/** The total's cells: the sheet's table sets the head and the rows, not a foot. */
const FOOT = "border-rule border-t px-2 py-3";

const MIB = 1024 ** 2;

/**
 * Settings, Logs: today's bytes against the daily cap, the last 30 days
 * by app, and the cap and retention. Without ClickHouse there is nothing
 * stored, and the page says which variable turns it on.
 */
export default async function LogsSettingsPage() {
  const { team } = await requireTeam();
  const db = getDrizzle();
  const settings = logsSettingsOf(db, team.id);
  const apps = teamApps(db, team.id);
  const names = new Map(apps.map((a) => [a.num, a.name]));
  // eslint-disable-next-line react-hooks/purity
  const now = Date.now();
  const ch = clickhouse();
  let usage: { today: number; byApp: AppUsage[] } | null = null;
  if (ch)
    try {
      const nums = apps.map((a) => a.num);
      const [today, byApp] = await Promise.all([
        todayBytes(ch, nums, now),
        usageByApp(ch, nums, now),
      ]);
      usage = { today, byApp };
    } catch (err) {
      console.error("[logs] usage not read", err);
    }
  const cap = settings.dailyCapBytes;
  const share = usage ? Math.min(1, usage.today / cap) : 0;
  const total = usage
    ? usage.byApp.reduce(
        (t, r) => ({ lines: t.lines + r.lines, bytes: t.bytes + r.bytes }),
        { lines: 0, bytes: 0 },
      )
    : null;
  return (
    <>
      <FormSection title="Today" description="Since midnight UTC.">
        {!ch ? (
          <p className="text-muted text-[14.5px]">
            Logs are stored in ClickHouse, which this server does not have. Set
            CLICKHOUSE_URL to turn them on.
          </p>
        ) : !usage ? (
          <p className="text-muted text-[14.5px]">
            Usage is not available right now.
          </p>
        ) : (
          <div>
            <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-[14.5px]">
              <span className="font-medium">Stored</span>
              <span className="tabular-nums">
                {formatBytes(usage.today)} of {formatBytes(cap)}
              </span>
            </p>
            <div
              className="bg-rule mt-2 h-1.5 w-full overflow-hidden rounded-full"
              role="progressbar"
              aria-label="Stored today"
              aria-valuenow={Math.min(usage.today, cap)}
              aria-valuemin={0}
              aria-valuemax={cap}
            >
              <div
                className={`h-full rounded-full ${share >= 1 ? "bg-fail" : "bg-ink"}`}
                style={{ width: `${Math.round(share * 100)}%` }}
              />
            </div>
            {share >= 1 && (
              <p className="text-fail mt-1.5 text-[13px]">
                At the cap. Lines are refused until midnight UTC.
              </p>
            )}
          </div>
        )}
      </FormSection>

      <FormSection
        title={`Last ${USAGE_DAYS} days`}
        description="By app, today included."
      >
        {!ch ? (
          <p className="text-muted text-[14.5px]">No lines.</p>
        ) : !usage || !total ? (
          <p className="text-muted text-[14.5px]">
            Usage is not available right now.
          </p>
        ) : usage.byApp.length === 0 ? (
          <p className="sheet px-4 py-3 text-[14.5px] lg:px-5">No lines.</p>
        ) : (
          <div className="sheet">
            <table className="sheet-table text-[14px]">
              <thead>
                <tr>
                  <th scope="col">App</th>
                  <th scope="col" className="!text-right">
                    Lines
                  </th>
                  <th scope="col" className="!text-right">
                    Size
                  </th>
                </tr>
              </thead>
              <tbody>
                {usage.byApp.map((r) => (
                  <tr key={r.appNum}>
                    <td className="max-w-0 truncate">
                      {names.get(r.appNum) ?? "A removed app"}
                    </td>
                    <td className="text-right tabular-nums">
                      {formatCount(r.lines)}
                    </td>
                    <td className="text-right tabular-nums">
                      {formatBytes(r.bytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
              {usage.byApp.length > 1 && (
                <tfoot>
                  <tr className="font-medium">
                    <td className={`${FOOT} pl-4 lg:pl-5`}>All</td>
                    <td className={`${FOOT} text-right tabular-nums`}>
                      {formatCount(total.lines)}
                    </td>
                    <td
                      className={`${FOOT} pr-4 text-right tabular-nums lg:pr-5`}
                    >
                      {formatBytes(total.bytes)}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
      </FormSection>

      <FormSection
        title="Cap and retention"
        description="Past the cap, lines are refused until midnight UTC."
      >
        {canManage(team) ? (
          <LogsSettingsForm
            capMb={Math.round(cap / MIB)}
            retentionDays={settings.retentionDays}
            minMb={LOGS_CAP_MIN_BYTES / MIB}
            maxMb={logsCapMaxBytes() / MIB}
            choices={LOGS_RETENTION_CHOICES}
          />
        ) : (
          <p className="text-[14.5px]">
            {formatBytes(cap)} a day, kept {settings.retentionDays} days.
          </p>
        )}
      </FormSection>
    </>
  );
}
