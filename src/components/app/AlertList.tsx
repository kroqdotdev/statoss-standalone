import Link from "next/link";
import type { ReactNode } from "react";
import { actOnAlertFromMenu } from "@/app/app/[pageId]/alerts/actions";
import { LocalTime } from "@/components/LocalTime";
import type { AlertSeverity, AlertStatus } from "@/db/schema";
import { formatDuration } from "@/lib/format";
import type { AlertRow, RowProject } from "@/lib/on-call-views";
import { AlertActions } from "./AlertForms";
import { ScopeTag } from "./AppMark";
import { EmptyState } from "./EmptyState";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";

/*
 * Severity in the signal colours' own sense: critical fails, an error is
 * amber; warnings and infos are not signals, so they stay neutral. State
 * chips are neutral but for resolved, which is green as a monitor coming
 * back is.
 */
const SEVERITY: Record<AlertSeverity, { label: string; chip: string }> = {
  critical: { label: "Critical", chip: "bg-fail-tint text-fail" },
  error: { label: "Error", chip: "bg-timeout-tint text-timeout-ink" },
  warning: { label: "Warning", chip: "bg-bg-sunken text-ink" },
  info: { label: "Info", chip: "bg-bg-sunken text-muted" },
};

const STATUS: Record<AlertStatus, { label: string; chip: string }> = {
  triggered: { label: "Triggered", chip: "border border-rule-strong text-ink" },
  acknowledged: {
    label: "Acknowledged",
    chip: "border border-rule-strong text-ink",
  },
  resolved: { label: "Resolved", chip: "bg-up-tint text-up" },
};

export function SeverityChip({ severity }: { severity: AlertSeverity }) {
  const s = SEVERITY[severity];
  return <span className={`chip ${s.chip}`}>{s.label}</span>;
}

export function AlertStatusChip({
  status,
  snoozed = false,
}: {
  status: AlertStatus;
  snoozed?: boolean;
}) {
  const s = STATUS[status];
  return (
    <span className={`chip ${s.chip}`}>{snoozed ? "Snoozed" : s.label}</span>
  );
}

/** "Acknowledged by Ana in the dashboard", "Resolved after 1 h by Grafana", or nothing while it waits. */
export function alertStateLine(row: AlertRow): string | null {
  if (row.resolvedAt !== null)
    return `Resolved after ${formatDuration(row.resolvedAt - row.createdAt)}${row.resolvedBy ? ` by ${row.resolvedBy}` : ""}`;
  if (row.status === "acknowledged")
    return `${row.snoozed ? "Snoozed" : "Acknowledged"}${row.acknowledgedBy ? ` by ${row.acknowledgedBy}` : ""}`;
  return null;
}

/** What a held alert waits for: its maintenance window, or its source's next summary. */
function heldNote(row: AlertRow): string {
  if (row.held) return " Held until the maintenance window ends.";
  if (row.inSummary === "next") return " In the next summary.";
  if (row.inSummary === "sent") return " Sent in a summary.";
  return "";
}

/**
 * Where it came from, when it opened and how often: the line under an
 * alert. "Grafana on db-2"; the sender's own name for the machine is left
 * out when it only repeats the source's.
 */
export function AlertMeta({ row, now }: { row: AlertRow; now: number }) {
  const on =
    row.affected && row.affected.toLowerCase() !== row.from.toLowerCase()
      ? ` on ${row.affected}`
      : "";
  const state = alertStateLine(row);
  return (
    <>
      {row.from}
      {on}, opened <LocalTime ts={row.createdAt} style="when" now={now} />
      {row.count > 1 ? `, triggered ${row.count} times` : ""}.
      {state ? ` ${state}` : ""}
      {state && row.ackUntil !== null && (
        <>
          {" "}
          until <LocalTime ts={row.ackUntil} style="when" now={now} />
        </>
      )}
      {state ? "." : ""}
      {heldNote(row)}
    </>
  );
}

/** The alert's dot: red while critical and waiting, amber for the rest waiting, grey once someone has it. */
function AlertDot({ row }: { row: AlertRow }) {
  const tone =
    row.status === "resolved"
      ? "bg-up"
      : row.status === "acknowledged"
        ? "bg-rule-strong"
        : row.severity === "critical"
          ? "bg-fail ring-fail-tint ring-[3px]"
          : "bg-timeout";
  return (
    <span
      aria-hidden="true"
      className={`mt-[7px] size-2.5 shrink-0 rounded-full ${tone}`}
    />
  );
}

/** What the row says about who has it or is getting it, under the source line. */
export interface AlertPaging {
  /** "Paging through Production, level 1 of 2." */
  text: string;
  nextAt: number | null;
}

/** An incident the alert is on, for its row's button and menu. */
export interface AlertIncidentLink {
  id: string;
  title: string;
}

export interface AlertListRow {
  row: AlertRow;
  /** A status page's name; a project's on-call page's project's. */
  pageName: string;
  /**
   * On a project's on-call page, which is no status page: no incident can
   * be posted from it.
   */
  internal?: boolean;
  /** The page's project, where the list holds several projects' alerts. */
  project?: RowProject | null;
  paging: AlertPaging | null;
  incident: AlertIncidentLink | null;
}

/**
 * "From monitor Checkout on Shop EU": the source and the status page. The
 * page is left out under a project of the same name, which the row has
 * just said.
 */
export function alertFrom(
  from: string,
  pageName: string,
  projectName?: string | null,
): string {
  // "Monitor Checkout" reads as "monitor Checkout" mid-sentence.
  const source = from.startsWith("Monitor ")
    ? `monitor ${from.slice("Monitor ".length)}`
    : from;
  return projectName === pageName
    ? `From ${source}`
    : `From ${source} on ${pageName}`;
}

/** The row's menu: the same as its buttons, plus the rarer things. */
export function alertMenu(
  row: AlertRow,
  incident: AlertIncidentLink | null,
  /** False on a project's on-call page, where no incident goes. */
  incidents = true,
): MenuItem[] {
  const detail = `/app/${row.pageId}/alerts/${row.id}`;
  const act = (label: string, value: string): MenuItem => ({
    label,
    action: actOnAlertFromMenu,
    fields: { alertId: row.id, act: value },
  });
  const open = row.status !== "resolved";
  return [
    { label: "Open the alert", href: detail },
    ...(open
      ? [
          { separator: true } as const,
          ...(row.status === "triggered" || row.snoozed
            ? [act("Acknowledge", "acknowledge")]
            : [act("Unacknowledge", "unacknowledge")]),
          act("Resolve", "resolve"),
          act("Snooze 1 h", "snooze-60"),
          act("Snooze 4 h", "snooze-240"),
          act("Snooze 24 h", "snooze-1440"),
        ]
      : []),
    { separator: true },
    ...(incident
      ? [
          {
            label: "Open the incident",
            href: `/app/${row.pageId}/incidents/${incident.id}`,
          },
        ]
      : incidents
        ? [{ label: "Post an incident", href: `${detail}#incidents` }]
        : []),
    { label: "Add a note", href: `${detail}#note` },
  ];
}

/** The figure at the row's right: how long it has been open, or took to resolve. */
function AlertReadout({ row, now }: { row: AlertRow; now: number }) {
  const resolved = row.resolvedAt !== null;
  return (
    <div className="shrink-0 text-right">
      <div className="font-display text-[1.45rem] leading-none font-medium tabular-nums sm:text-[1.55rem]">
        {formatDuration((resolved ? row.resolvedAt! : now) - row.createdAt)}
      </div>
      <div className="text-muted mt-1 text-[12px]">
        {resolved ? "to resolve" : "open"}
      </div>
    </div>
  );
}

/**
 * Alerts as rows: dot, number and summary with its severity, whose it is
 * where several projects' alerts are listed, where from and on which page,
 * who is paged or has it, the buttons, and how long it has been open at
 * the right. Each row's menu holds the same and the rarer things. The
 * list is a sheet; with no rows the sheet holds the sentence saying so,
 * and the one thing to do next where there is one.
 */
export function AlertList({
  rows,
  now,
  empty,
  action,
}: {
  rows: AlertListRow[];
  now: number;
  empty: string;
  /** With no rows: what makes the first one, as a button or a link. */
  action?: ReactNode;
}) {
  if (rows.length === 0)
    return action ? (
      <EmptyState className="mt-4" action={action}>
        {empty}
      </EmptyState>
    ) : (
      <p className="sheet mt-4 px-4 py-3 text-[14.5px] lg:px-5">{empty}</p>
    );
  return (
    <ul className="sheet sheet-list mt-4">
      {rows.map(({ row, pageName, internal, project, paging, incident }) => {
        const state = alertStateLine(row);
        return (
          <ContextRow
            key={row.id}
            as="li"
            items={alertMenu(row, incident, !internal)}
            label={`Alert #${row.number}`}
            className="sheet-row flex gap-3 px-4 py-4 lg:px-5"
          >
            <AlertDot row={row} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                <span className="font-display text-muted text-[15px] font-medium tabular-nums">
                  #{row.number}
                </span>
                <Link
                  href={`/app/${row.pageId}/alerts/${row.id}`}
                  className="min-w-0 text-[15.5px] font-medium break-words underline-offset-4 hover:underline"
                >
                  {row.summary}
                </Link>
                <SeverityChip severity={row.severity} />
                {/* Open ones say so by their buttons, resolved ones by their list. */}
                {row.status === "acknowledged" && (
                  <AlertStatusChip status={row.status} snoozed={row.snoozed} />
                )}
                {row.grouped > 0 && (
                  <span className="chip bg-bg-sunken text-muted">
                    +{row.grouped} grouped
                  </span>
                )}
              </div>
              <p className="text-muted mt-1 text-[13.5px] leading-snug">
                {project && (
                  <>
                    <ScopeTag
                      mark={project.mark}
                      project={project.name}
                      size="sm"
                      className="text-ink"
                    />{" "}
                  </>
                )}
                {alertFrom(row.from, pageName, project?.name)}, opened{" "}
                <LocalTime ts={row.createdAt} style="when" now={now} />
                {row.count > 1 ? `, triggered ${row.count} times` : ""}.
                {heldNote(row)}
              </p>
              {state ? (
                <p className="text-muted mt-0.5 text-[13.5px] leading-snug">
                  {state}
                  {row.ackUntil !== null && (
                    <>
                      {" "}
                      until{" "}
                      <LocalTime ts={row.ackUntil} style="when" now={now} />
                    </>
                  )}
                  .
                </p>
              ) : (
                paging && (
                  <p className="text-muted mt-0.5 text-[13.5px] leading-snug">
                    {paging.text}
                    {paging.nextAt !== null && (
                      <>
                        {" "}
                        Next level{" "}
                        <LocalTime ts={paging.nextAt} style="when" now={now} />.
                      </>
                    )}
                  </p>
                )
              )}
              {row.status !== "resolved" && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <AlertActions
                    alertId={row.id}
                    status={row.status}
                    snoozed={row.snoozed}
                    quiet
                  />
                  {incident && (
                    <Link
                      href={`/app/${row.pageId}/incidents/${incident.id}`}
                      className="btn-ghost btn-sm"
                    >
                      Open incident
                    </Link>
                  )}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-start gap-1">
              <AlertReadout row={row} now={now} />
              <RowMenuButton />
            </div>
          </ContextRow>
        );
      })}
    </ul>
  );
}
