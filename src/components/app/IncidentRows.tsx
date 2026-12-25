import Link from "next/link";
import type { ReactNode } from "react";
import {
  deleteIncident,
  endMaintenanceFromMenu,
  resolveIncidentFromMenu,
} from "@/app/app/[pageId]/incidents/actions";
import { LocalTime } from "@/components/LocalTime";
import { formatDuration } from "@/lib/format";
import {
  maintenancePhase,
  STATUS_LABELS,
  type IncidentView,
} from "@/lib/incidents";
import { ContextRow, RowMenuButton, type MenuItem } from "./Menu";

/** An incident's state as a chip: its status, or a window's phase. */
export function IncidentChip({
  view,
  now,
}: {
  view: IncidentView;
  now: number;
}) {
  let label: string;
  let tone: string;
  if (view.kind === "maintenance") {
    const phase = maintenancePhase(view, now);
    label =
      phase === "scheduled"
        ? "Planned"
        : phase === "in-progress"
          ? "In progress"
          : "Completed";
    tone =
      phase === "in-progress"
        ? "bg-slow-tint text-slow"
        : "bg-bg-sunken text-muted";
  } else if (view.resolvedAt !== null) {
    label = "Resolved";
    tone = "bg-bg-sunken text-muted";
  } else {
    label =
      STATUS_LABELS[view.status as keyof typeof STATUS_LABELS] ?? view.status;
    tone =
      view.status === "monitoring"
        ? "bg-slow-tint text-slow"
        : view.impact === "none"
          ? "bg-bg-sunken text-muted"
          : "bg-fail-tint text-fail";
  }
  return <span className={`chip ${tone}`}>{label}</span>;
}

/** The dot before an incident: red while it is open, a ring for a window. */
function IncidentDot({ view, now }: { view: IncidentView; now: number }) {
  let c = "bg-rule-strong";
  if (view.kind === "maintenance") {
    if (maintenancePhase(view, now) === "in-progress")
      c = "bg-transparent ring-2 ring-inset ring-slow";
  } else if (view.resolvedAt === null) {
    c =
      view.impact === "none" ? "bg-slow" : "bg-fail ring-fail-tint ring-[3px]";
  }
  return (
    <span
      aria-hidden="true"
      className={`mt-[7px] size-2.5 shrink-0 rounded-full ${c}`}
    />
  );
}

/** "Open 43 min, since 17:33. Partial outage." as the row's second line. */
export function incidentStateLine(view: IncidentView, now: number): ReactNode {
  const at = (ts: number) => <LocalTime ts={ts} style="when" now={now} />;
  if (view.kind === "maintenance") {
    const phase = maintenancePhase(view, now);
    if (phase === "scheduled")
      return (
        <>
          {at(view.startedAt)} to {at(view.endsAt ?? view.startedAt)}
        </>
      );
    if (phase === "in-progress") return <>Until {at(view.endsAt ?? now)}</>;
    return <>Done {at(view.resolvedAt ?? view.endsAt ?? now)}</>;
  }
  if (view.resolvedAt !== null)
    return `Resolved after ${formatDuration(view.resolvedAt - view.startedAt)}`;
  return (
    <>
      Open {formatDuration(now - view.startedAt)}, since {at(view.startedAt)}
    </>
  );
}

/** The actions on an incident, for its row's menu and its page's. */
export function incidentMenu(
  view: IncidentView,
  pageId: string,
  now: number,
  { onPage = false }: { onPage?: boolean } = {},
): MenuItem[] {
  const href = `/app/${pageId}/incidents/${view.id}`;
  const open =
    view.kind === "incident"
      ? view.resolvedAt === null
      : maintenancePhase(view, now) === "in-progress";
  const items: MenuItem[] = onPage
    ? []
    : [
        { label: "Open", href },
        ...(open || view.kind === "incident"
          ? [{ label: "Post an update", href }]
          : []),
      ];
  if (open)
    items.push(
      view.kind === "incident"
        ? {
            label: "Resolve",
            action: resolveIncidentFromMenu,
            fields: { incidentId: view.id },
            confirm: `Resolve ${view.title}? Subscribers are told it is over.`,
          }
        : {
            label: "End now",
            action: endMaintenanceFromMenu,
            fields: { incidentId: view.id },
            confirm: "End the maintenance now?",
          },
    );
  if (items.length > 0) items.push({ separator: true });
  items.push({
    label: view.kind === "incident" ? "Delete incident" : "Delete window",
    action: deleteIncident,
    fields: { incidentId: view.id },
    confirm: "Delete it and its updates from the page?",
    danger: true,
  });
  return items;
}

/**
 * One incident or maintenance window in a list: dot, title with its
 * state, one line of when and what it covers, and its next step as a
 * button, with the rest in the menu. A row of a list on a sheet.
 */
export function IncidentRow({
  view,
  pageId,
  now,
  monitors,
}: {
  view: IncidentView;
  pageId: string;
  now: number;
  /** Whether the row names the monitors it covers. */
  monitors?: boolean;
}) {
  const href = `/app/${pageId}/incidents/${view.id}`;
  const open =
    view.kind === "incident"
      ? view.resolvedAt === null
      : maintenancePhase(view, now) === "in-progress";
  const next =
    view.kind === "incident" && open ? (
      <Link href={href} className="btn-primary btn-sm">
        Post an update
      </Link>
    ) : (
      <Link href={href} className="btn-secondary btn-sm">
        Open
      </Link>
    );
  return (
    <ContextRow
      as="li"
      items={incidentMenu(view, pageId, now)}
      label={view.title}
      className="sheet-row flex gap-3 px-4 py-3.5 lg:px-5"
    >
      <IncidentDot view={view} now={now} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <Link
            href={href}
            className="text-[15.5px] leading-tight font-medium break-words hover:underline"
          >
            {view.title}
          </Link>
          <IncidentChip view={view} now={now} />
          {view.internal && (
            <span className="chip bg-bg-sunken text-muted">Internal</span>
          )}
        </div>
        <p className="text-muted mt-1 text-[13.5px] leading-snug">
          {view.kind === "maintenance" ? "Maintenance. " : ""}
          {incidentStateLine(view, now)}
          {view.auto && view.updates.length <= 1
            ? ", opened automatically"
            : ""}
          {monitors !== false && view.monitors.length > 0
            ? `. Affects ${view.monitors.map((m) => m.name).join(", ")}.`
            : "."}
        </p>
      </div>
      <div className="flex shrink-0 items-start gap-1">
        <span className="max-sm:hidden">{next}</span>
        <RowMenuButton />
      </div>
    </ContextRow>
  );
}
