import type { FooterLink } from "@/db/schema";
import { FootLinks } from "./FootLinks";
import { AutoRefresh } from "./AutoRefresh";
import { Postmortem, scope, statusLabel, Updates, when } from "./IncidentList";
import { ZoneName } from "@/components/LocalTime";
import { ViewerFoot, type ViewerLine } from "./StatusPageView";
import type { HistoryMonth } from "@/lib/incident-history";
import {
  IMPACT_LABELS,
  maintenancePhase,
  type IncidentView,
} from "@/lib/incidents";

/** Where a page under the status page links to. */
export interface SubpageLinks {
  /** The status page itself. */
  home: string;
  /** Its incident history. */
  history: string;
  /** Each incident's page, under "<incidents>/<id>". */
  incidents: string;
  /** Whether the status page has an updates section to point at. */
  updates: boolean;
  supportUrl: string | null;
  /** Whether the footer says "Powered by StatOSS". */
  poweredBy: boolean;
  /** The owner's links at the foot of the page. */
  footerLinks: FooterLink[];
  /** On a private page: who is signed in, and where signing out posts. */
  viewer: ViewerLine | null;
}

/** The logo and the way back to the status page. */
function SubpageTop({
  name,
  logoUrl,
  home,
}: {
  name: string;
  logoUrl: string | null;
  home: string;
}) {
  return (
    <div className="mb-10">
      {logoUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={logoUrl}
          alt=""
          className="mb-6 h-10 max-w-[14rem] object-contain object-left"
        />
      )}
      <a href={home} className="link text-[15px]">
        {name} status
      </a>
    </div>
  );
}

function SubpageFoot({ tz, links }: { tz: string; links: SubpageLinks }) {
  return (
    <footer className="border-rule text-muted mt-12 border-t pt-6 text-[13px] leading-relaxed">
      <p>
        Times are <ZoneName fallback={tz} />.
      </p>
      {links.viewer && <ViewerFoot viewer={links.viewer} />}
      <FootLinks links={links.footerLinks} poweredBy={links.poweredBy} />
    </footer>
  );
}

/** "Resolved", "Investigating", "In progress": where an incident stands. */
function standing(view: IncidentView, now: number): string {
  if (view.kind === "maintenance") {
    const phase = maintenancePhase(view, now);
    return phase === "scheduled"
      ? "Scheduled"
      : phase === "in-progress"
        ? "In progress"
        : "Completed";
  }
  return statusLabel(view.status);
}

/** One incident or maintenance window on a page of its own, for linking to. */
export function IncidentPageView({
  name,
  logoUrl,
  view,
  now,
  tz,
  links,
}: {
  name: string;
  logoUrl: string | null;
  view: IncidentView;
  now: number;
  tz: string;
  links: SubpageLinks;
}) {
  const open =
    view.kind === "incident"
      ? view.resolvedAt === null
      : maintenancePhase(view, now) !== "completed";
  // How bad it is matters while it lasts; a resolved one just says so.
  const impact =
    open && view.kind === "incident" && view.impact !== "none"
      ? IMPACT_LABELS[view.impact]
      : null;
  return (
    <main className="mx-auto w-full max-w-[46rem] px-5 py-12 sm:py-20">
      {open && <AutoRefresh />}
      <SubpageTop name={name} logoUrl={logoUrl} home={links.home} />
      <article>
        <h1 className="page-title text-[2rem] leading-tight font-semibold">
          {view.kind === "maintenance" ? "Maintenance: " : ""}
          {view.title}
        </h1>
        <p className="mt-4 text-[15px]">
          <span className="font-medium">{standing(view, now)}.</span>
          {impact && ` ${impact}.`}
        </p>
        <p className="text-muted mt-1.5 text-[14px] leading-relaxed">
          {when(view, now, tz)}
          {scope(view)}
        </p>
        <Updates view={view} now={now} tz={tz} />
        {view.postmortem && <Postmortem text={view.postmortem} />}
      </article>
      <p className="mt-10 flex flex-wrap gap-x-6 gap-y-2 text-[15px]">
        <a href={links.history} className="link">
          Incident history
        </a>
        {links.updates && (
          <a href={`${links.home}#updates`} className="link">
            Get updates
          </a>
        )}
        {links.supportUrl && (
          <a href={links.supportUrl} className="link">
            Contact support
          </a>
        )}
      </p>
      <SubpageFoot tz={tz} links={links} />
    </main>
  );
}

/** Past incidents and maintenance by month, as far back as the server keeps them. */
export function HistoryPageView({
  name,
  logoUrl,
  months,
  days,
  now,
  tz,
  links,
  later,
  earlier,
  more = false,
}: {
  name: string;
  logoUrl: string | null;
  /** The months on this page of the history, newest first. */
  months: HistoryMonth[];
  /** How far back the history goes. */
  days: number;
  now: number;
  tz: string;
  links: SubpageLinks;
  /** Links to the newer and older pages of the history, when there are any. */
  later: string | null;
  earlier: string | null;
  /** Whether these months hold more incidents than are listed. */
  more?: boolean;
}) {
  return (
    <main className="mx-auto w-full max-w-[46rem] px-5 py-12 sm:py-20">
      <SubpageTop name={name} logoUrl={logoUrl} home={links.home} />
      <h1 className="page-title text-[2rem] leading-tight font-semibold">
        Incident history
      </h1>
      <p className="text-muted mt-3 text-[15px]">
        Incidents and maintenance from the last {days} days. Open ones are on
        the{" "}
        <a href={links.home} className="link">
          status page
        </a>
        .
      </p>
      {months.map((month) => (
        <section
          key={month.key}
          aria-labelledby={`month-${month.key}`}
          className="border-rule mt-10 border-t pt-6"
        >
          <h2
            id={`month-${month.key}`}
            className="page-heading text-[17px] leading-tight font-medium"
          >
            {month.label}
          </h2>
          {month.from && month.incidents.length > 0 && (
            <p className="text-muted mt-1 text-[13.5px]">From {month.from}.</p>
          )}
          {month.incidents.length === 0 ? (
            <p className="text-muted mt-2 text-[14px]">
              {month.from
                ? `No incidents from ${month.from}.`
                : "No incidents."}
            </p>
          ) : (
            <ul className="mt-4 space-y-4">
              {month.incidents.map((view) => (
                <li key={view.id}>
                  <h3 className="page-minor text-[15px] leading-tight font-medium">
                    <a
                      href={`${links.incidents}/${view.id}`}
                      className="decoration-rule-strong hover:decoration-ink underline decoration-1 underline-offset-4"
                    >
                      {view.kind === "maintenance" ? "Maintenance: " : ""}
                      {view.title}
                    </a>
                  </h3>
                  <p className="text-muted mt-1 text-[13.5px]">
                    {when(view, now, tz)}
                    {scope(view)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
      {more && (
        <p className="text-muted mt-8 text-[14px]">
          The latest 500 incidents in these months are listed.
        </p>
      )}
      {(later || earlier) && (
        <nav
          aria-label="More history"
          className="mt-10 flex flex-wrap justify-between gap-4 text-[15px]"
        >
          {later ? (
            <a href={later} className="link">
              Later months
            </a>
          ) : (
            <span />
          )}
          {earlier && (
            <a href={earlier} className="link">
              Earlier months
            </a>
          )}
        </nav>
      )}
      <SubpageFoot tz={tz} links={links} />
    </main>
  );
}
