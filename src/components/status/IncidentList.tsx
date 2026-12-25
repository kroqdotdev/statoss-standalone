import { Fragment, type ReactNode } from "react";
import { LocalTime, LocalWindow } from "@/components/LocalTime";
import { formatDuration } from "@/lib/format";
import {
  autoOnly,
  maintenancePhase,
  STATUS_LABELS,
  type IncidentView,
} from "@/lib/incidents";

export function statusLabel(status: string): string {
  return status in STATUS_LABELS
    ? STATUS_LABELS[status as keyof typeof STATUS_LABELS]
    : status === "completed"
      ? "Completed"
      : status;
}

export function scope(view: IncidentView): string {
  if (view.monitors.length === 0) return "";
  return ` Affects ${view.monitors.map((m) => m.name).join(", ")}.`;
}

/**
 * One line about when: started, planned window, or resolved, with the
 * times in the visitor's zone (`tz` until the browser takes over).
 */
export function when(view: IncidentView, now: number, tz: string): ReactNode {
  const at = (ts: number, style: "dateTime" | "when" = "dateTime") => (
    <LocalTime ts={ts} style={style} now={now} fallback={tz} />
  );
  if (view.kind === "maintenance" && view.endsAt !== null) {
    const phase = maintenancePhase(view, now);
    if (phase === "scheduled")
      return (
        <>
          Planned{" "}
          <LocalWindow
            from={view.startedAt}
            to={view.endsAt}
            now={now}
            fallback={tz}
          />
          .
        </>
      );
    if (phase === "in-progress")
      return <>In progress until {at(view.endsAt)}.</>;
    return (
      <>
        {at(view.startedAt)}, lasted{" "}
        {formatDuration((view.resolvedAt ?? view.endsAt) - view.startedAt)}.
      </>
    );
  }
  if (view.resolvedAt !== null)
    return (
      <>
        {at(view.startedAt)}, resolved after{" "}
        {formatDuration(view.resolvedAt - view.startedAt)}.
      </>
    );
  return (
    <>
      Since {at(view.startedAt, "when")}, {formatDuration(now - view.startedAt)}{" "}
      so far.
    </>
  );
}

/** The DOM id a monitor's "Incident open" link points at. */
export function incidentAnchor(id: string): string {
  return `incident-${id}`;
}

/**
 * A post-mortem is typed as plain text. Blank lines separate paragraphs,
 * and a short line on its own with no full stop is a heading, as is a line
 * that starts with #, the way incident files write one.
 */
export function postmortemBlocks(
  text: string,
): Array<{ heading: boolean; text: string }> {
  const blocks = text
    // A marked heading stands alone, blank line after it or not.
    .replace(/^(#{1,6}[ \t].*)$/gm, "\n$1\n")
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b !== "");
  return blocks.map((b, i) => {
    const marked = /^#{1,6}[ \t]+(.+)$/.exec(b);
    if (marked) return { heading: true, text: marked[1] };
    return {
      heading:
        i < blocks.length - 1 &&
        !b.includes("\n") &&
        b.length <= 60 &&
        !/[.!?,;:]$/.test(b),
      text: b,
    };
  });
}

export function Postmortem({ text }: { text: string }) {
  return (
    <div className="border-rule mt-3 border-l-2 pl-4 text-[14px] leading-relaxed">
      <p className="page-label text-muted mb-1 text-[12.5px] font-medium tracking-wide uppercase">
        Post-mortem
      </p>
      {postmortemBlocks(text).map((block, i) =>
        block.heading ? (
          <p key={i} className={`font-medium ${i > 0 ? "mt-3" : ""}`}>
            {block.text}
          </p>
        ) : (
          <p key={i} className={`whitespace-pre-line ${i > 0 ? "mt-2" : ""}`}>
            {block.text}
          </p>
        ),
      )}
    </div>
  );
}

export function Updates({
  view,
  now,
  tz,
}: {
  view: IncidentView;
  now: number;
  tz: string;
}) {
  return (
    <ol className="mt-3 space-y-2.5 text-[14px] leading-relaxed">
      {view.updates.map((u) => (
        <li key={u.id} className="grid gap-x-3 sm:grid-cols-[7.5rem_1fr]">
          <span className="text-muted text-[13px]">
            <LocalTime
              ts={u.createdAt}
              style="dateTime"
              now={now}
              fallback={tz}
            />
          </span>
          <span>
            <span className="font-medium">{statusLabel(u.status)}.</span>{" "}
            <span className="whitespace-pre-line">{u.body}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

const TONE: Record<string, string> = {
  incident: "bg-fail",
  maintenance: "bg-rule-strong",
};

/** An incident's title, linked to its own page when it has one. */
function Title({
  view,
  path,
}: {
  view: IncidentView;
  /** Where the page's incidents live, e.g. "/s/acme/incidents"; null draws no link. */
  path: string | null;
}) {
  const text = `${view.kind === "maintenance" ? "Maintenance: " : ""}${view.title}`;
  if (path === null) return <>{text}</>;
  return (
    <a
      href={`${path}/${view.id}`}
      className="decoration-rule-strong hover:decoration-ink underline decoration-1 underline-offset-4"
    >
      {text}
    </a>
  );
}

/** Open incidents and maintenance, shown under the headline. */
export function CurrentIncidents({
  incidents,
  now,
  tz = "UTC",
  path = null,
  as: Heading = "h2",
}: {
  incidents: IncidentView[];
  now: number;
  tz?: string;
  /** Where each incident's own page is, under "<path>/<id>"; null links none. */
  path?: string | null;
  /** A page shown inside another is not one of its headings: "p". */
  as?: "h2" | "p";
}) {
  if (incidents.length === 0) return null;
  // Incidents a check opened and nobody has written on share one card when
  // there is anything else to read, so the card with the words comes first.
  const folded =
    incidents.length > 1 ? incidents.filter((v) => autoOnly(v)) : [];
  const cards = incidents.filter((v) => !folded.includes(v));
  // The folded card sits with the incidents, before any maintenance.
  const foldedAfter = cards.filter((v) => v.kind === "incident").length;
  const foldedCard =
    folded.length === 0 ? null : (
      <article className="border-rule bg-bg-raised rounded-xl border px-5 py-4">
        <p className="text-muted text-[13.5px]">
          Opened automatically by failed checks
        </p>
        <ul className="mt-2 space-y-2">
          {folded.map((view) => (
            <li key={view.id} id={incidentAnchor(view.id)}>
              <Heading className="page-minor flex items-center gap-2.5 text-[15.5px] leading-tight font-medium">
                <span
                  aria-hidden="true"
                  className={`block size-2 shrink-0 rounded-full ${TONE.incident}`}
                />
                <Title view={view} path={path} />
              </Heading>
              <p className="text-muted mt-0.5 pl-[1.125rem] text-[13.5px]">
                {when(view, now, tz)}
              </p>
            </li>
          ))}
        </ul>
      </article>
    );
  return (
    <section aria-label="Current incidents" className="mt-10 space-y-6">
      {foldedAfter === 0 && foldedCard}
      {cards.map((view, i) => (
        <Fragment key={view.id}>
          <article
            id={incidentAnchor(view.id)}
            className="border-rule bg-bg-raised rounded-xl border px-5 py-4"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
              <Heading className="page-heading flex items-center gap-2.5 text-[17px] leading-tight font-medium">
                <span
                  aria-hidden="true"
                  className={`block size-2 shrink-0 rounded-full ${
                    view.kind === "maintenance"
                      ? TONE.maintenance
                      : TONE.incident
                  }`}
                />
                <Title view={view} path={path} />
              </Heading>
              <span className="text-muted text-[13.5px]">
                {view.kind === "maintenance"
                  ? maintenancePhase(view, now) === "scheduled"
                    ? "Scheduled"
                    : "In progress"
                  : statusLabel(view.status)}
              </span>
            </div>
            <p className="text-muted mt-1.5 text-[13.5px]">
              {when(view, now, tz)}
              {scope(view)}
            </p>
            <Updates view={view} now={now} tz={tz} />
          </article>
          {i === foldedAfter - 1 && foldedCard}
        </Fragment>
      ))}
    </section>
  );
}

/** Resolved incidents and finished maintenance, at the foot of the page. */
export function PastIncidents({
  incidents,
  now,
  days,
  tz = "UTC",
  path = null,
  history = null,
  as: Heading = "h2",
}: {
  incidents: IncidentView[];
  now: number;
  days: number;
  tz?: string;
  /** Where each incident's own page is; null links none. */
  path?: string | null;
  /** The page's incident history, for what is older than `days`. */
  history?: string | null;
  /** A page shown inside another is not one of its headings: "p". */
  as?: "h2" | "p";
}) {
  const Name = Heading === "p" ? "p" : "h3";
  return (
    <section
      aria-label="Past incidents"
      className="border-rule mt-4 border-t py-8"
    >
      <Heading className="page-heading text-[17px] leading-tight font-medium">
        Past incidents
      </Heading>
      {incidents.length === 0 ? (
        <p className="text-muted mt-2 text-[14px]">
          No incidents in the last {days} days.
        </p>
      ) : (
        <div className="mt-4 space-y-6">
          {incidents.map((view) => (
            <article key={view.id}>
              <Name className="page-minor text-[15px] leading-tight font-medium">
                <Title view={view} path={path} />
              </Name>
              <p className="text-muted mt-1 text-[13.5px]">
                {when(view, now, tz)}
                {scope(view)}
              </p>
              <Updates view={view} now={now} tz={tz} />
              {view.postmortem && <Postmortem text={view.postmortem} />}
            </article>
          ))}
        </div>
      )}
      {history !== null && (
        <p className="mt-6 text-[14px]">
          <a href={history} className="link">
            Incident history
          </a>
        </p>
      )}
    </section>
  );
}
