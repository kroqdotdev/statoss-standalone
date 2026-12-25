import type { FooterLink } from "@/db/schema";
import { Announce } from "./Announce";
import { FootLinks } from "./FootLinks";
import { AutoRefresh } from "./AutoRefresh";
import { FoldGroup } from "./FoldGroup";
import {
  CurrentIncidents,
  incidentAnchor,
  PastIncidents,
  statusLabel,
} from "./IncidentList";
import { MonitorSection, type MonitorView } from "./MonitorSection";
import type { StripIncident } from "./CheckStrip";
import { RangeSwitch } from "./RangeSwitch";
import { RollCall } from "./RollCall";
import { headlineFor, StatusHeadline } from "./StatusHeadline";
import { FeedUpdates, SubscribeForm, type Feeds } from "./SubscribeForm";
import { accentVars } from "@/lib/accent";
import { OVERVIEW_MIN } from "@/lib/overview";
import { statedByMonitor } from "@/lib/stated";
import { LINE_DASHES } from "@/lib/buckets";
import { LATENCY_TYPES } from "@/lib/monitor-types";
import { unlinedLocations, type Unlined } from "@/lib/location-legend";
import { RegionLines, regionLines } from "./RegionLines";
import { ZoneName } from "@/components/LocalTime";
import { formatInterval, joinPlaces } from "@/lib/format";
import { openImpacts, type IncidentView } from "@/lib/incidents";
import type { IncidentImpact } from "@/lib/state";
import { DEFAULT_RANGE, RANGES, type RangeKey } from "@/lib/ranges";
import {
  overallStatus,
  ownOf,
  pageOverall,
  regionalOnly,
  SEVERITY,
  type MonitorStatus,
} from "@/lib/state";

export interface MonitorGroup {
  name: string | null;
  monitors: MonitorView[];
}

/** Monitors in page order, gathered by group name as each first appears. */
export function groupMonitors(monitors: MonitorView[]): MonitorGroup[] {
  const groups: MonitorGroup[] = [];
  for (const m of monitors) {
    const name = m.group?.trim() ? m.group.trim() : null;
    const group = groups.find((g) => g.name === name);
    if (group) group.monitors.push(m);
    else groups.push({ name, monitors: [m] });
  }
  return groups;
}

function groupLine(statuses: MonitorStatus[]): string {
  const down = statuses.filter((s) => s === "down").length;
  const slow = statuses.filter((s) => s === "slow").length;
  const n = statuses.length;
  if (down > 0) return `${down} of ${n} down`;
  if (slow > 0) return `${slow} of ${n} slow`;
  if (statuses.every((s) => s === "unknown")) return "Waiting";
  return n === 1 ? "Responding" : `All ${n} responding`;
}

const GROUP_TONE: Record<ReturnType<typeof overallStatus>, string> = {
  operational: "text-up",
  degraded: "text-slow",
  partial: "text-fail",
  major: "text-fail",
  unknown: "text-muted",
};

/**
 * One legend entry per check location, with the stroke the strips draw it
 * in, then the locations drawn without a line: those whose readings count
 * but have no line of their own, and those checked for up and down only.
 */
export function LocationKeys({
  locations,
  quiet = [],
  unlined = { timed: [], upOnly: [] },
}: {
  locations: string[];
  /** Locations whose checks have stopped arriving, named as such. */
  quiet?: string[];
  unlined?: Unlined;
}) {
  return (
    <>
      {locations.map((label, i) => (
        <span key={label} className="flex items-center gap-1.5">
          <svg aria-hidden="true" width="18" height="12" viewBox="0 0 18 12">
            <path
              d="M0 6H18"
              stroke="var(--ink)"
              strokeWidth={1.25}
              strokeOpacity={0.7}
              strokeDasharray={LINE_DASHES[i % LINE_DASHES.length]}
            />
          </svg>
          {label}
          {quiet.includes(label) && (
            <span className="text-muted">(no checks lately)</span>
          )}
        </span>
      ))}
      {unlined.timed.map((label) => (
        <span key={label}>{label}</span>
      ))}
      {unlined.upOnly.length > 0 && (
        <span>{unlined.upOnly.join(", ")}: up and down only</span>
      )}
    </>
  );
}

/** What the colours mean, as colours. The front page's example uses it too. */
export function Legend({
  slow,
  deploys,
  locations,
  runsNote,
  opens,
  quiet,
  unlined = { timed: [], upOnly: [] },
  lanes = false,
}: {
  slow: boolean;
  /** Whether the page draws deploy markers on its strips. */
  deploys: boolean;
  /** The check locations drawn as lines, in the order of their strokes. */
  locations: string[];
  runsNote: string | null;
  /** Whether a bar opens the checks behind it. */
  opens: boolean;
  /** Locations that have gone quiet, see quietLocations. */
  quiet: string[];
  /** Locations named without a line, see unlinedLocations. */
  unlined?: Unlined;
  /** Whether the strips have a lane per region under them. */
  lanes?: boolean;
}) {
  const items: Array<[string, string]> = [
    ["bg-up-soft", "passed, height is the response time"],
    ["bg-timeout", "timed out"],
    ["bg-fail", "failed"],
  ];
  // The colour a slow bar is drawn in, not its darker top edge.
  if (slow) items.push(["bg-slow-soft", "slow"]);
  return (
    <div className="text-muted space-y-1.5 text-[13px] leading-snug">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {items.map(([color, label]) => (
          <span key={label} className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`block h-3 w-1.5 rounded-[1px] ${color}`}
            />
            {label}
          </span>
        ))}
        {slow && (
          <span className="flex items-center gap-1.5">
            {/* The dashed rule a strip draws at its slow threshold. */}
            <span
              aria-hidden="true"
              className="border-slow block w-4 border-t border-dashed opacity-70"
            />
            slow above
          </span>
        )}
        {deploys && (
          <span className="flex items-center gap-1.5">
            {/* The same dashed rule the strip draws at a deploy. */}
            <span
              aria-hidden="true"
              className="border-ink mx-[2.5px] block h-3 border-l border-dashed opacity-60"
            />
            deploy marker
          </span>
        )}
        {lanes && (
          <span className="flex items-center gap-1.5">
            <span aria-hidden="true" className="flex gap-px">
              <span className="bg-up block h-1.5 w-1.5 rounded-[1px] opacity-45" />
              <span className="bg-fail block h-1.5 w-1.5 rounded-[1px]" />
            </span>
            each region, under the bars
          </span>
        )}
        {runsNote && <span>{runsNote}</span>}
        {opens && <span>Select a bar for its checks.</span>}
      </div>
      {(locations.length > 0 || unlined.upOnly.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>Checked from</span>
          <LocationKeys locations={locations} quiet={quiet} unlined={unlined} />
        </div>
      )}
    </div>
  );
}

/** Every location some strip draws a line for, in the order of their strokes. */
export function locationOrder(monitors: MonitorView[]): string[] {
  return [
    ...new Set(monitors.flatMap((m) => (m.lines ?? []).map((l) => l.label))),
  ].sort((a, b) => a.localeCompare(b));
}

/**
 * Locations whose checks stopped arriving while others carried on: the
 * newest bucket with a reading from them is three or more behind the
 * newest bucket with a reading from anywhere. A prober that is down, or
 * one that was retired, shows here instead of as a line that just ends.
 */
export function quietLocations(monitors: MonitorView[]): string[] {
  const lastSeen = new Map<string, number>();
  let newest = -1;
  // Only the types checked at the server's interval: an hourly certificate
  // has gaps of its own that say nothing about the location.
  for (const m of monitors.filter((m) => LATENCY_TYPES.has(m.type)))
    for (const line of m.lines ?? []) {
      let last = -1;
      for (let i = line.up.length - 1; i >= 0; i--)
        if (line.up[i] > 0) {
          last = i;
          break;
        }
      lastSeen.set(line.label, Math.max(lastSeen.get(line.label) ?? -1, last));
      newest = Math.max(newest, last);
    }
  return [...lastSeen]
    .filter(([, last]) => newest - last >= 3)
    .map(([label]) => label)
    .sort((a, b) => a.localeCompare(b));
}

/** An incident in a page's range, with the monitors it named; none is the whole page. */
export interface BarIncident {
  id: string;
  title: string;
  startedAt: number;
  resolvedAt: number | null;
  monitorIds: string[];
  /** The state each named monitor's row was given. */
  impacts?: Record<string, IncidentImpact>;
}

/** At most this many incidents per strip, the newest: enough for a year's bars. */
const BAR_INCIDENTS = 30;

/** The incidents one monitor's strip names, each linked to its page. */
export function barIncidentsFor(
  incidents: BarIncident[],
  monitorId: string,
  path: string,
): StripIncident[] {
  return incidents
    .filter(
      (i) => i.monitorIds.length === 0 || i.monitorIds.includes(monitorId),
    )
    .slice(0, BAR_INCIDENTS)
    .map((i) => ({
      id: i.id,
      title: i.title,
      from: i.startedAt,
      to: i.resolvedAt,
      href: `${path}/${i.id}`,
      impact: i.impacts?.[monitorId],
    }));
}

/** How the owner dressed the page. Everything here is optional. */
export interface PageBranding {
  logoUrl: string | null;
  description: string | null;
  supportUrl: string | null;
  /** #rrggbb, or null for the default ink. */
  accent: string | null;
  theme: "auto" | "light" | "dark";
  /** The zone times are shown in. */
  timezone: string;
  /** The owner's CSS, after ours; never holds a "<" (page-customization.ts). */
  customCss: string | null;
  /** The owner's links at the foot of the page. */
  footerLinks: FooterLink[];
}

export const PLAIN_BRANDING: PageBranding = {
  logoUrl: null,
  description: null,
  supportUrl: null,
  accent: null,
  theme: "auto",
  timezone: "UTC",
  customCss: null,
  footerLinks: [],
};

/**
 * The page root: the house look in the owner's theme (or the visitor's, on
 * auto), the owner's accent, and the public-page tokens.
 */
/** Who is signed in to a private page, and where signing out posts. */
export interface ViewerLine {
  label: string;
  signOut: string;
}

/** The footer's line on a private page: who is in, and a way out. */
export function ViewerFoot({ viewer }: { viewer: ViewerLine }) {
  return (
    <form action={viewer.signOut} method="post" className="mt-2">
      <input type="hidden" name="signout" value="1" />
      {viewer.label}{" "}
      <button type="submit" className="hover:text-ink underline">
        Sign out
      </button>
    </form>
  );
}

export function BrandFrame({
  branding,
  children,
}: {
  branding: PageBranding;
  children: React.ReactNode;
}) {
  const themeClass =
    branding.theme === "dark"
      ? "house-dark"
      : branding.theme === "light"
        ? "house-light"
        : "";
  const style = accentVars(branding.accent) as React.CSSProperties | undefined;
  return (
    <div
      className={`public-page house house-page ${themeClass} flex flex-1 flex-col`}
      style={style}
    >
      {branding.customCss && (
        // Set as HTML so a ">" in a selector is not escaped. The CSS has no
        // "<", so it cannot end this element and start another.
        <style dangerouslySetInnerHTML={{ __html: branding.customCss }} />
      )}
      {children}
    </div>
  );
}

export function StatusPageView({
  name,
  monitors,
  range,
  now,
  basePath,
  intervalSeconds,
  historyDays,
  retentionDays = historyDays,
  paused = null,
  budget = null,
  incidents = { current: [], past: [] },
  incidentDays = 30,
  subscribe = null,
  branding = PLAIN_BRANDING,
  showDeploys = false,
  checksUrl = null,
  vendorsCount = false,
  home = DEFAULT_RANGE,
  foldGroups = false,
  overview = false,
  overviewHidden = [],
  incidentsPath = null,
  historyPath = null,
  feeds = null,
  poweredBy = true,
  viewer = null,
  barIncidents = [],
}: {
  name: string;
  monitors: MonitorView[];
  range: RangeKey;
  now: number;
  basePath: string;
  intervalSeconds: number;
  /** How far back the server keeps totals; longer ranges are not offered. */
  historyDays: number;
  /** How long raw checks are kept, which bounds the failed-run lists. */
  retentionDays?: number;
  /** The past 30 days against the page's uptime target, or null without one. */
  budget?: string | null;
  /** A line about checks the server's limits have paused, or null. */
  paused?: string | null;
  incidents?: { current: IncidentView[]; past: IncidentView[] };
  incidentDays?: number;
  /** The subscribe box, when the page takes subscribers. */
  subscribe?: {
    action: string;
    notice: { text: string; form: boolean } | null;
    /** Where "Add to Slack" posts, when the server has a Slack app. */
    slackAction?: string | null;
    /** Where "Add to Discord" posts, when the server has a Discord app. */
    discordAction?: string | null;
    /** Where a Discord or Teams channel's URL posts; null on a private page. */
    channelAction?: string | null;
    /** The docs on making a channel's URL. */
    channelHelp?: string | null;
    /** The Turnstile frame, when sign-ups are checked. */
    humanCheck?: string | null;
    /** A private page's signed-in viewer's address, filled in. */
    email?: string | null;
    /** Whether the server sends mail, which the email box needs. */
    emailOn?: boolean;
  } | null;
  branding?: PageBranding;
  /** Whether the owner shows deploy markers, which adds them to the legend. */
  showDeploys?: boolean;
  /** Where the checks behind a bar are fetched; without it bars do not open. */
  checksUrl?: string | null;
  /** The owner's switch: vendor components count toward the headline. */
  vendorsCount?: boolean;
  /** The range the page opens on, which its bare address shows. */
  home?: RangeKey;
  /** The owner's switch: a group whose monitors are all up is folded to one line. */
  foldGroups?: boolean;
  /** The owner's switch: every monitor by name with its state, under the headline. */
  overview?: boolean;
  /** Monitor ids the owner left out of that list. */
  overviewHidden?: string[];
  /** Where each incident's own page is, under "<path>/<id>"; null links none. */
  incidentsPath?: string | null;
  /** The page's incident history, for incidents older than the page lists. */
  historyPath?: string | null;
  /** The page's feeds, offered with the updates. */
  feeds?: Feeds | null;
  /** Whether the footer says "Powered by StatOSS": the page's switch and the server's. */
  poweredBy?: boolean;
  /** On a private page: who is signed in, and where signing out posts. */
  viewer?: ViewerLine | null;
  /** Incidents in the range, named on the bars of the monitors they touched. */
  barIncidents?: BarIncident[];
}) {
  const tz = branding.timezone;
  const locations = locationOrder(monitors);
  // Components that follow a vendor and sit in no group of the owner's are
  // gathered at the end: they are other people's services, told apart from
  // what this page answers for. They do not move the headline either.
  const thirdParty = monitors.filter(
    (m) => m.vendor && !(m.group ?? "").trim(),
  );
  const own = ownOf(monitors, (m) => Boolean(m.vendor), vendorsCount);
  const listed = monitors.filter((m) => !thirdParty.includes(m));
  const groups = groupMonitors(listed);
  const grouped = groups.some((g) => g.name !== null);
  // Which monitors an open incident names, so their rows point at its card.
  const affected = new Map<string, { href: string; title: string }>();
  for (const view of incidents.current) {
    if (view.kind !== "incident" || view.impact === "none") continue;
    for (const m of view.monitors)
      if (!affected.has(m.id))
        affected.set(m.id, {
          href: `#${incidentAnchor(view.id)}`,
          title: view.title,
        });
  }
  const quiet = quietLocations(monitors);
  const unlined = unlinedLocations(monitors);
  // Everything checked, for the sentences about checks.
  const checked = monitors.filter((m) => m.type !== "component");
  const overall = pageOverall(
    own.map((m) => m.status),
    openImpacts(incidents.current),
    regionalOnly(own),
  );
  const regions = regionLines(listed);
  const headlineIncidents = incidents.current
    .filter((i) => i.kind === "incident" && i.impact !== "none")
    .sort((a, b) => SEVERITY[b.impact] - SEVERITY[a.impact]);
  const headlineText = headlineFor(name, overall, own, headlineIncidents);
  // What a screen reader is told when it changes: the headline, and the
  // newest update, including one that just resolved an incident.
  const newest = [...incidents.current, ...incidents.past]
    .flatMap((view) => view.updates.map((u) => ({ view, u })))
    .sort((a, b) => b.u.createdAt - a.u.createdAt)[0];
  const updates = subscribe !== null || feeds !== null;
  // What open incidents and maintenance say about each row.
  const stated = statedByMonitor(
    incidents.current,
    monitors.map((m) => m.id),
    now,
  );
  const onBars = (id: string) =>
    incidentsPath === null
      ? []
      : barIncidentsFor(barIncidents, id, incidentsPath);
  return (
    <main className="mx-auto w-full max-w-[46rem] px-5 py-12 sm:py-20">
      <AutoRefresh intervalMs={Math.min(intervalSeconds, 60) * 1000} />
      {branding.logoUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={branding.logoUrl}
          alt=""
          className="mb-8 h-10 max-w-[14rem] object-contain object-left"
        />
      )}
      <StatusHeadline
        site={name}
        overall={overall}
        monitors={own}
        now={now}
        incidents={headlineIncidents}
        description={branding.description}
        updatedAt={now}
        tz={tz}
      />
      <Announce
        headline={headlineText}
        update={
          newest
            ? {
                at: newest.u.createdAt,
                text: `${newest.view.title}: ${statusLabel(newest.u.status)}. ${newest.u.body}`,
              }
            : null
        }
      />
      {(updates || branding.supportUrl) && (
        <p className="mt-6 flex flex-wrap gap-x-6 gap-y-2 text-[15px]">
          {updates && (
            <a href="#updates" className="link">
              Get updates
            </a>
          )}
          {branding.supportUrl && (
            <a href={branding.supportUrl} className="link">
              Contact support
            </a>
          )}
        </p>
      )}
      <RegionLines lines={regions} now={now} />
      {overview && monitors.length >= OVERVIEW_MIN && (
        <RollCall
          groups={[
            ...groups.map((g) => ({
              // Beside third-party services alone, the page's own monitors
              // go under the page's name.
              name: grouped
                ? (g.name ?? "Other")
                : thirdParty.length > 0
                  ? name
                  : null,
              monitors: g.monitors,
            })),
            ...(thirdParty.length > 0
              ? [{ name: "Third-party services", monitors: thirdParty }]
              : []),
          ]}
          stated={stated}
          hidden={new Set(overviewHidden)}
          now={now}
        />
      )}
      <CurrentIncidents
        incidents={incidents.current}
        now={now}
        tz={tz}
        path={incidentsPath}
      />

      {monitors.length > 0 && (
        <>
          <div className="mt-12 flex flex-wrap items-baseline justify-between gap-x-8 gap-y-3 pb-5 sm:mt-16">
            <RangeSwitch
              current={range}
              basePath={basePath}
              maxDays={historyDays}
              home={home}
            />
            <Legend
              slow={monitors.some(
                (m) => m.judgesSpeed ?? m.slowThresholdMs !== null,
              )}
              deploys={showDeploys}
              locations={locations}
              quiet={quiet}
              unlined={unlined}
              lanes={regions.length > 0}
              opens={checksUrl !== null}
              runsNote={
                RANGES[range].days > retentionDays
                  ? `Failed runs listed for the last ${retentionDays} days.`
                  : null
              }
            />
          </div>

          {grouped
            ? groups.map((group) => {
                const statuses = group.monitors.map((m) => m.status);
                const rows = group.monitors.map((m) => (
                  <MonitorSection
                    key={m.id}
                    monitor={m}
                    stated={stated.get(m.id)}
                    incidents={onBars(m.id)}
                    range={range}
                    now={now}
                    incident={affected.get(m.id) ?? null}
                    as="h3"
                    tz={tz}
                    locationOrder={locations}
                    checksUrl={checksUrl}
                  />
                ));
                const tone = GROUP_TONE[overallStatus(statuses)];
                // Folded while everything in it is up and no open incident
                // names it, so an "Incident open" link is never hidden.
                if (
                  foldGroups &&
                  statuses.every((st) => st === "up") &&
                  !group.monitors.some((m) => affected.has(m.id))
                )
                  return (
                    <FoldGroup
                      key={group.name ?? "\0"}
                      name={group.name ?? "Other"}
                      label={group.name ?? "Other monitors"}
                      line={groupLine(statuses)}
                      tone={tone}
                    >
                      {rows}
                    </FoldGroup>
                  );
                return (
                  <section
                    key={group.name ?? "\0"}
                    aria-label={group.name ?? "Other monitors"}
                    className="border-rule-strong border-t pt-6"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 pb-2">
                      <h2 className="page-group text-[15px] font-medium tracking-wide uppercase">
                        {group.name ?? "Other"}
                      </h2>
                      <span className={`text-[14px] ${tone}`}>
                        {groupLine(statuses)}
                      </span>
                    </div>
                    {rows}
                  </section>
                );
              })
            : listed.map((m) => (
                <MonitorSection
                  key={m.id}
                  monitor={m}
                  stated={stated.get(m.id)}
                  incidents={onBars(m.id)}
                  range={range}
                  now={now}
                  incident={affected.get(m.id) ?? null}
                  tz={tz}
                  locationOrder={locations}
                  checksUrl={checksUrl}
                />
              ))}
          {thirdParty.length > 0 && (
            <section
              aria-label="Third-party services"
              className="border-rule-strong mt-2 border-t pt-6"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 pb-2">
                <h2 className="page-group text-[15px] font-medium tracking-wide uppercase">
                  Third-party services
                </h2>
                {thirdParty.some(
                  (m) => m.status === "down" || m.status === "slow",
                ) ? (
                  <span
                    className={`text-[14px] ${GROUP_TONE[overallStatus(thirdParty.map((m) => m.status))]}`}
                  >
                    {groupLine(thirdParty.map((m) => m.status)).replace(
                      /slow$/,
                      "degraded",
                    )}
                  </span>
                ) : (
                  <span className="text-muted text-[13px]">
                    From their own status pages
                  </span>
                )}
              </div>
              {thirdParty.map((m) => (
                <MonitorSection
                  key={m.id}
                  monitor={m}
                  stated={stated.get(m.id)}
                  incidents={onBars(m.id)}
                  range={range}
                  now={now}
                  incident={affected.get(m.id) ?? null}
                  as="h3"
                  tz={tz}
                />
              ))}
            </section>
          )}
        </>
      )}

      <PastIncidents
        incidents={incidents.past}
        now={now}
        days={incidentDays}
        tz={tz}
        path={incidentsPath}
        history={historyPath}
      />
      {subscribe ? (
        <SubscribeForm
          action={subscribe.action}
          notice={subscribe.notice}
          slackAction={subscribe.slackAction ?? null}
          discordAction={subscribe.discordAction ?? null}
          channelAction={subscribe.channelAction ?? null}
          channelHelp={subscribe.channelHelp ?? null}
          email={subscribe.email ?? null}
          emailOn={subscribe.emailOn ?? true}
          humanCheck={subscribe.humanCheck ?? null}
          feeds={feeds}
          monitors={monitors.map((m) => ({
            id: m.id,
            name: m.name,
            group: m.group,
          }))}
        />
      ) : (
        feeds && <FeedUpdates feeds={feeds} />
      )}

      <footer className="border-rule text-muted border-t pt-6 text-[13px] leading-relaxed">
        {budget && <p className="mb-2">{budget}</p>}
        <p>
          {checked.length > 0
            ? `Checks run ${formatInterval(intervalSeconds)}. `
            : ""}
          Times are <ZoneName fallback={tz} />. The page reloads by itself.
          {paused ? ` ${paused}` : ""}
          {quiet.length > 0
            ? ` No checks have arrived from ${joinPlaces(quiet)} lately.`
            : ""}
        </p>
        {viewer && <ViewerFoot viewer={viewer} />}
        <FootLinks links={branding.footerLinks} poweredBy={poweredBy} />
      </footer>
    </main>
  );
}
