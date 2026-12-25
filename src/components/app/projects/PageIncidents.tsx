import { IncidentRow } from "@/components/app/IncidentRows";
import { getDrizzle } from "@/db";
import {
  allIncidents,
  maintenancePhase,
  type IncidentView,
} from "@/lib/incidents";

/** How many closed ones a page shows on its project's Incidents. */
export const CLOSED_SHOWN = 5;

/**
 * A page's incidents split as its own Incidents tab splits them: open
 * ones and maintenance in progress first, then the windows still to come,
 * soonest first, then the past, newest first, cut to the latest few.
 */
export function splitIncidents(
  incidents: IncidentView[],
  now: number,
): {
  open: IncidentView[];
  planned: IncidentView[];
  closed: IncidentView[];
} {
  const open = [
    ...incidents.filter((i) => i.kind === "incident" && i.resolvedAt === null),
    ...incidents.filter(
      (i) =>
        i.kind === "maintenance" &&
        i.resolvedAt === null &&
        maintenancePhase(i, now) === "in-progress",
    ),
  ];
  const isPlanned = (i: IncidentView) =>
    i.kind === "maintenance" &&
    i.resolvedAt === null &&
    maintenancePhase(i, now) === "scheduled";
  const planned = incidents
    .filter(isPlanned)
    .sort((a, b) => a.startedAt - b.startedAt);
  const closed = incidents
    .filter((i) => !open.includes(i) && !isPlanned(i))
    .slice(0, CLOSED_SHOWN);
  return { open, planned, closed };
}

/** A group's name on the sheet, on the paper colour of a table's head. */
const HEAD =
  "bg-surface-head text-muted border-rule flex h-9 items-center border-b px-4 text-[12.5px] font-medium lg:px-5";
/** Hairlines between a group's rows. */
const LIST = "[&>*+*]:border-rule [&>*+*]:border-t";

/**
 * One status page's incidents on its project's Incidents: what is open
 * now and the latest closed, each drawn as the page's Incidents tab draws
 * it, in two groups on one sheet.
 */
export function PageIncidents({
  pageId,
  now,
}: {
  pageId: string;
  now: number;
}) {
  const { open, planned, closed } = splitIncidents(
    allIncidents(getDrizzle(), pageId),
    now,
  );
  return (
    <>
      <h3 className={`${HEAD} sm:rounded-t-[11px]`}>Open</h3>
      {open.length === 0 ? (
        <p
          className={`px-4 py-3 text-[14.5px] lg:px-5 ${planned.length + closed.length === 0 ? "" : "border-rule border-b"}`}
        >
          Nothing open.
        </p>
      ) : (
        <ul
          className={`${LIST} ${planned.length + closed.length === 0 ? "sm:[&>li:last-child]:rounded-b-[11px]" : "border-rule border-b"}`}
        >
          {open.map((i) => (
            <IncidentRow key={i.id} view={i} pageId={pageId} now={now} />
          ))}
        </ul>
      )}
      {planned.length > 0 && (
        <>
          <h3 className={HEAD}>Planned</h3>
          <ul
            className={`${LIST} ${closed.length === 0 ? "sm:[&>li:last-child]:rounded-b-[11px]" : "border-rule border-b"}`}
          >
            {planned.map((i) => (
              <IncidentRow key={i.id} view={i} pageId={pageId} now={now} />
            ))}
          </ul>
        </>
      )}
      {closed.length > 0 && (
        <>
          <h3 className={HEAD}>Recently closed</h3>
          <ul className={`${LIST} sm:[&>li:last-child]:rounded-b-[11px]`}>
            {closed.map((i) => (
              <IncidentRow key={i.id} view={i} pageId={pageId} now={now} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}
