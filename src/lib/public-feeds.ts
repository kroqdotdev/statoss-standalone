import { serverLimits } from "./server-limits";
import { followsVendor, vendorName } from "./vendors";
import { escapeXml } from "./xml";
import { getDrizzle, getSqlite } from "@/db";
import type { MonitorType } from "@/db/schema";
import { getState, latestCheck, type StateRow } from "./checks";
import { isRegion, regionName } from "./regions";
import { formatSpan, formatUtcStamp, uptimePercent } from "./format";
import { icsCalendar, type IcsEvent } from "./ics";
import {
  currentIncidents,
  maintenanceWindows,
  openImpacts,
  pastIncidents,
  STATUS_LABELS,
  type IncidentView,
} from "./incidents";
import { DEFAULT_NOTICE, runningSeries, seriesMonitorIds } from "./maintenance";
import { startsBetween } from "./repeats";
import { checkLate, LATENCY_TYPES } from "./monitor-types";
import { statedByMonitor, statusWithStated } from "./stated";
import { pageUrl } from "./pages";
import { windowSummary } from "./queries";
import {
  ownOf,
  pageOverall,
  regionalOnly,
  type MonitorStatus,
  type Overall,
} from "./state";
import {
  dayFigures,
  effectiveStatus,
  INCIDENT_HISTORY_DAYS,
  type PageWithMonitors,
} from "./status-data";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The words and colours a badge uses for each headline state. */
export const BADGE: Record<
  Overall,
  { message: string; color: string; hex: string }
> = {
  operational: { message: "up", color: "brightgreen", hex: "#187a4f" },
  degraded: { message: "slow", color: "blue", hex: "#5b5fc7" },
  partial: { message: "partly down", color: "orange", hex: "#9c620c" },
  major: { message: "down", color: "red", hex: "#c03d27" },
  unknown: { message: "unknown", color: "lightgrey", hex: "#979a93" },
};

export interface StatusJson {
  page: {
    name: string;
    url: string;
    status: Overall;
    updatedAt: string;
    /** The oldest last check among the page's own monitors, or null before any. */
    lastCheckedAt: string | null;
    /** True when a monitor's checks have stopped arriving; its status is as old as lastCheckedAt. */
    stale: boolean;
  };
  monitors: Array<{
    id: string;
    name: string;
    type: MonitorType;
    group: string | null;
    /** The worse of its checks and the state an open incident gives it. */
    status: MonitorStatus;
    /**
     * What the owner has said about it: an open incident's state for it
     * (degraded, partial or major), or maintenance in progress; null for
     * nothing.
     */
    stated: "degraded" | "partial" | "major" | "maintenance" | null;
    since: string | null;
    lastCheckedAt: string | null;
    late: boolean;
    uptime24h: number | null;
    latencyMs24h: number | null;
    /**
     * While down from some regions and up in the others: those regions, by
     * name. Null when it is not down, or down everywhere.
     */
    downFrom: string[] | null;
    /** The vendor's status page a component follows, by name; null for the page's own monitors. */
    vendor: { name: string; url: string | null } | null;
  }>;
  /** The same list under its name before 14 Sep 2026, for readers written then. */
  checkpoints: StatusJson["monitors"];
  incidents: IncidentView[];
  maintenance: IncidentView[];
}

/** Everything a program needs to know about a page right now. */
export function statusJson(page: PageWithMonitors, now: number): StatusJson {
  const sqlite = getSqlite();
  const limits = serverLimits();
  const current = currentIncidents(getDrizzle(), page.id, now);
  const stated = statedByMonitor(
    current,
    page.monitors.map((m) => m.id),
    now,
  );
  // What the checks alone say, for the page's own status.
  const checked = new Map<string, MonitorStatus>();
  const monitors = page.monitors.map((m) => {
    const state = getState(sqlite, m.id);
    const said = stated.get(m.id);
    checked.set(m.id, effectiveStatus(m, state));
    const lastCheckedAt =
      m.type === "component" ? null : (latestCheck(sqlite, m.id)?.ts ?? null);
    const day = windowSummary(
      sqlite,
      m.id,
      now - DAY_MS,
      now + 1,
      m.slowThresholdMs,
    );
    return {
      id: m.id,
      name: m.name,
      type: m.type,
      group: m.groupName,
      status: statusWithStated(effectiveStatus(m, state), said),
      stated: (said?.impact ??
        (said?.maintenanceUntil
          ? "maintenance"
          : null)) as StatusJson["monitors"][number]["stated"],
      since: state ? new Date(state.since).toISOString() : null,
      lastCheckedAt:
        lastCheckedAt === null ? null : new Date(lastCheckedAt).toISOString(),
      late: checkLate(
        m.type,
        lastCheckedAt,
        limits.intervalSeconds,
        now,
        m.intervalSeconds,
      ),
      // Floored, like the page: one failure never reads as 100.
      uptime24h: uptimePercent(day.up, day.total),
      // As the strip says it: the median, each region levelled to its
      // fastest shared place. A heartbeat, a certificate or a domain has none.
      latencyMs24h:
        day.up === 0 || !LATENCY_TYPES.has(m.type)
          ? null
          : dayFigures(m, page.latencyLocations, now).medianMs,
      downFrom: regionalScope(state),
      vendor: followsVendor(m)
        ? { name: vendorName(m.vendorUrl ?? ""), url: m.vendorUrl }
        : null,
    };
  });
  const own = ownOf(monitors, (c) => c.vendor !== null, page.vendorsCount);
  const stale = pageStaleness(page, now);
  return {
    page: {
      name: page.name,
      url: pageUrl(page),
      // A vendor's trouble is shown, not counted: the page speaks for itself.
      // From the checks and the incidents' impacts, as the headline and the
      // badge read it: a stated row is already in its incident's impact.
      status: pageOverall(
        own.map((c) => checked.get(c.id) ?? c.status),
        openImpacts(current),
        regionalOnly(own),
      ),
      updatedAt: new Date(now).toISOString(),
      lastCheckedAt:
        stale.lastCheckedAt === null
          ? null
          : new Date(stale.lastCheckedAt).toISOString(),
      stale: stale.late,
    },
    monitors,
    checkpoints: monitors,
    incidents: current.filter((i) => i.kind === "incident"),
    maintenance: current.filter((i) => i.kind === "maintenance"),
  };
}

/**
 * How old the page's status is: the oldest last check among its own
 * checked monitors, and whether any of them is late. The badge and
 * status.json say so, so a stalled scheduler does not read as healthy.
 */
export function pageStaleness(
  page: PageWithMonitors,
  now: number,
): { lastCheckedAt: number | null; late: boolean } {
  const sqlite = getSqlite();
  const limits = serverLimits();
  // The oldest check overall, and the oldest among the late ones: an
  // hourly certificate is older than a minute-old HTTP check without being late.
  let oldest: number | null = null;
  let oldestLate: number | null = null;
  for (const m of ownOf(page.monitors, followsVendor, page.vendorsCount)) {
    if (m.type === "component" || m.type === "heartbeat") continue;
    const ts = latestCheck(sqlite, m.id)?.ts ?? null;
    if (ts === null) continue;
    if (oldest === null || ts < oldest) oldest = ts;
    if (
      checkLate(m.type, ts, limits.intervalSeconds, now, m.intervalSeconds) &&
      (oldestLate === null || ts < oldestLate)
    )
      oldestLate = ts;
  }
  return oldestLate === null
    ? { lastCheckedAt: oldest, late: false }
    : { lastCheckedAt: oldestLate, late: true };
}

/** The badge's extra words when the page's checks are late, or null. */
export function badgeStale(page: PageWithMonitors, now: number): string | null {
  const { lastCheckedAt, late } = pageStaleness(page, now);
  return late && lastCheckedAt !== null
    ? `checked ${formatSpan(now - lastCheckedAt)} ago`
    : null;
}

export function badgeOverall(
  page: PageWithMonitors,
  now = Date.now(),
): Overall {
  const sqlite = getSqlite();
  const own = ownOf(page.monitors, followsVendor, page.vendorsCount).map(
    (m) => {
      const state = getState(sqlite, m.id);
      return {
        status: effectiveStatus(m, state),
        downFrom: regionalScope(state),
      };
    },
  );
  return pageOverall(
    own.map((m) => m.status),
    openImpacts(currentIncidents(getDrizzle(), page.id, now)),
    regionalOnly(own),
  );
}

/** The regions a monitor is down from, by name, when not all of them. */
export function regionalScope(
  state: Pick<StateRow, "status" | "scope"> | undefined,
): string[] | null {
  if (state?.status !== "down" || !state.scope) return null;
  const names = state.scope.filter(isRegion).map((r) => regionName(r));
  return names.length > 0 ? names : null;
}

/** Rough text width in Verdana 11px, the badge font. */
function textWidth(text: string): number {
  return Math.round(text.length * 6.4 + 10);
}

/** A flat badge in the shields.io style: "<label> | <message>". */
export function badgeSvg(
  overall: Overall,
  label = "status",
  /** "checked 14 min ago" when the checks are late: the word stays, the colour goes grey. */
  stale: string | null = null,
): string {
  const message = stale
    ? `${BADGE[overall].message}, ${stale}`
    : BADGE[overall].message;
  const hex = stale ? BADGE.unknown.hex : BADGE[overall].hex;
  const lw = textWidth(label);
  const mw = textWidth(message);
  const w = lw + mw;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${escapeXml(label)}: ${escapeXml(message)}">
<title>${escapeXml(label)}: ${escapeXml(message)}</title>
<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#fff" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>
<clipPath id="r"><rect width="${w}" height="20" rx="3" fill="#fff"/></clipPath>
<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#555"/><rect x="${lw}" width="${mw}" height="20" fill="${hex}"/><rect width="${w}" height="20" fill="url(#s)"/></g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
<text x="${lw / 2}" y="15" fill="#010101" fill-opacity=".3" textLength="${lw - 10}" lengthAdjust="spacingAndGlyphs">${escapeXml(label)}</text><text x="${lw / 2}" y="14" textLength="${lw - 10}" lengthAdjust="spacingAndGlyphs">${escapeXml(label)}</text>
<text x="${lw + mw / 2}" y="15" fill="#010101" fill-opacity=".3" textLength="${mw - 10}" lengthAdjust="spacingAndGlyphs">${escapeXml(message)}</text><text x="${lw + mw / 2}" y="14" textLength="${mw - 10}" lengthAdjust="spacingAndGlyphs">${escapeXml(message)}</text>
</g></svg>`;
}

/** The shields.io endpoint format, so a README can style the badge itself. */
export function badgeJson(
  overall: Overall,
  label = "status",
  stale: string | null = null,
) {
  const message = stale
    ? `${BADGE[overall].message}, ${stale}`
    : BADGE[overall].message;
  const color = stale ? BADGE.unknown.color : BADGE[overall].color;
  return { schemaVersion: 1, label, message, color };
}

/**
 * One feed entry's words, shared by RSS and Atom: the title, when it was
 * last touched, and a body that carries what the page shows. A planned
 * window says when it is; every update carries its status word; a
 * post-mortem comes last, and a planned window is dated by when it was
 * posted, not by a start in the future.
 */
function feedEntry(
  view: IncidentView,
  now: number,
): { title: string; stamp: number; published: number; body: string } {
  const latest = view.updates[0];
  const posted = view.updates[view.updates.length - 1]?.createdAt;
  const stamp =
    latest?.createdAt ??
    (view.startedAt > now ? (posted ?? now) : view.startedAt);
  const title = `${view.kind === "maintenance" ? "Maintenance: " : ""}${view.title}`;
  const lines: string[] = [];
  if (view.kind === "maintenance" && view.endsAt !== null)
    lines.push(
      `${view.resolvedAt !== null ? "Was planned" : "Planned"} ${formatUtcStamp(view.startedAt)} to ${formatUtcStamp(view.endsAt)}.`,
    );
  if (view.monitors.length > 0)
    lines.push(`Affects ${view.monitors.map((m) => m.name).join(", ")}.`);
  for (const u of view.updates.slice().reverse()) {
    const word =
      STATUS_LABELS[u.status as keyof typeof STATUS_LABELS] ??
      (u.status === "completed" ? "Completed" : u.status);
    lines.push(`${formatUtcStamp(u.createdAt)}, ${word}: ${u.body}`);
  }
  if (view.postmortem) lines.push(`Post-mortem: ${view.postmortem}`);
  return {
    title,
    stamp,
    published: view.startedAt > now ? stamp : view.startedAt,
    body: lines.join("\n\n"),
  };
}

/** An RSS 2.0 feed of the page's incidents and maintenance, newest first. */
export function feedXml(page: PageWithMonitors, now: number): string {
  const db = getDrizzle();
  const url = pageUrl(page);
  const items = [
    ...currentIncidents(db, page.id, now),
    ...pastIncidents(db, page.id, now - INCIDENT_HISTORY_DAYS * DAY_MS, now),
  ].sort((a, b) => b.startedAt - a.startedAt);
  const entries = items
    .map((view) => {
      const { title, stamp, body } = feedEntry(view, now);
      return `<item>
<title>${escapeXml(title)}</title>
<link>${escapeXml(`${url.replace(/\/$/, "")}/incidents/${view.id}`)}</link>
<guid isPermaLink="false">${escapeXml(`urn:statoss:incident:${view.id}`)}</guid>
<pubDate>${new Date(stamp).toUTCString()}</pubDate>
<description>${escapeXml(body)}</description>
</item>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
<title>${escapeXml(page.name)} status</title>
<link>${escapeXml(url)}</link>
<description>Incidents and maintenance on ${escapeXml(page.name)}</description>
<lastBuildDate>${new Date(now).toUTCString()}</lastBuildDate>
${entries}
</channel>
</rss>`;
}

/** The same incidents as an Atom feed, for readers that want one. */
export function feedAtom(page: PageWithMonitors, now: number): string {
  const db = getDrizzle();
  const url = pageUrl(page).replace(/\/$/, "");
  const items = [
    ...currentIncidents(db, page.id, now),
    ...pastIncidents(db, page.id, now - INCIDENT_HISTORY_DAYS * DAY_MS, now),
  ].sort((a, b) => b.startedAt - a.startedAt);
  const entries = items
    .map((view) => {
      const { title, stamp, published, body } = feedEntry(view, now);
      return `<entry>
<title>${escapeXml(title)}</title>
<link href="${escapeXml(`${url}/incidents/${view.id}`)}"/>
<id>${escapeXml(`urn:statoss:incident:${view.id}`)}</id>
<published>${new Date(published).toISOString()}</published>
<updated>${new Date(stamp).toISOString()}</updated>
<content type="text">${escapeXml(body)}</content>
</entry>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>${escapeXml(page.name)} status</title>
<link href="${escapeXml(url)}"/>
<link rel="self" href="${escapeXml(`${url}/feed.atom`)}"/>
<id>${escapeXml(`urn:statoss:page:${page.id}`)}</id>
<author><name>${escapeXml(page.name)}</name></author>
<updated>${new Date(now).toISOString()}</updated>
${entries}
</feed>`;
}

/** How far back and ahead the maintenance calendar reaches. */
export const CALENDAR_BACK_MS = 30 * DAY_MS;
export const CALENDAR_AHEAD_MS = 90 * DAY_MS;

/**
 * The page's maintenance as an iCalendar feed: windows planned and done in
 * the last 30 days, and what repeating entries will plan in the next 90.
 * A window keeps its UID from before it is planned to after it ends, so a
 * calendar updates it rather than adding another.
 */
export function maintenanceIcs(page: PageWithMonitors, now: number): string {
  const db = getDrizzle();
  const url = pageUrl(page).replace(/\/$/, "");
  const names = new Map(page.monitors.map((m) => [m.id, m.name]));
  const affects = (ids: string[]) => {
    const named = ids.flatMap((id) => names.get(id) ?? []);
    return named.length > 0 ? `Affects ${named.join(", ")}.` : null;
  };
  const summary = (title: string) => `${page.name}: ${title}`;
  const events: IcsEvent[] = maintenanceWindows(
    db,
    page.id,
    now - CALENDAR_BACK_MS,
  ).map((view) => {
    const notice = view.updates[view.updates.length - 1]?.body ?? "";
    const end =
      view.resolvedAt !== null && view.resolvedAt < (view.endsAt ?? Infinity)
        ? view.resolvedAt
        : (view.endsAt ?? view.startedAt);
    return {
      uid: view.repeat
        ? `${view.repeat.seriesId}-${view.repeat.at}@statoss`
        : `${view.id}@statoss`,
      start: view.startedAt,
      end: Math.max(end, view.startedAt),
      stamp: view.updates[0]?.createdAt ?? view.startedAt,
      summary: summary(view.title),
      description: [notice, affects(view.monitors.map((m) => m.id))]
        .filter(Boolean)
        .join("\n\n"),
      url: `${url}/incidents/${view.id}`,
    };
  });
  for (const series of runningSeries(db, page.id))
    for (const start of startsBetween(
      series,
      Math.max(series.madeThrough, now),
      now + CALENDAR_AHEAD_MS,
      60,
    ))
      events.push({
        uid: `${series.id}-${start}@statoss`,
        start,
        end: start + series.durationMs,
        stamp: series.createdAt.getTime(),
        summary: summary(series.title),
        description: [
          series.body || DEFAULT_NOTICE,
          affects(seriesMonitorIds(series)),
        ]
          .filter(Boolean)
          .join("\n\n"),
        url,
      });
  events.sort((a, b) => a.start - b.start);
  return icsCalendar(`${page.name} maintenance`, events, now);
}

/**
 * A script tag that draws a dot, a few words and a link where it is placed.
 * It reads status.json from the same origin it was loaded from, passing on
 * a ?key= from its own address for password-protected pages. It asks every
 * minute while its tab is on screen, and at once when the tab comes back,
 * so a visitor never looks at an older status than before; a hidden tab
 * asks nothing. status.json's own 30 seconds of caching applies.
 */
export function widgetJs(): string {
  return `(function(){
var s=document.currentScript||(function(){var all=document.querySelectorAll('script[src*="widget.js"]');return all[all.length-1]})();if(!s||!s.parentNode)return;
var src=new URL(s.src);var base=src.origin+src.pathname.replace(/widget\\.js$/,"");
var key=src.searchParams.get("key");var q=key?"?key="+encodeURIComponent(key):"";
var el=document.createElement("a");el.href=base;el.target="_blank";el.rel="noopener";
el.style.cssText="display:inline-flex;align-items:center;gap:.5em;font:14px/1.2 system-ui,sans-serif;color:inherit;text-decoration:none;";
var dot=document.createElement("span");dot.style.cssText="display:inline-block;width:.6em;height:.6em;border-radius:50%;background:#979a93;";
var text=document.createElement("span");text.textContent=s.getAttribute("data-loading")||"Checking status";
el.appendChild(dot);el.appendChild(text);s.parentNode.insertBefore(el,s);
var words={operational:"All systems up",degraded:"Running slowly",partial:"Partly down",major:"Down",unknown:"Status unknown"};
var colors={operational:"#187a4f",degraded:"#5b5fc7",partial:"#9c620c",major:"#c03d27",unknown:"#979a93"};
function load(){if(document.hidden)return;fetch(base+"status.json"+q).then(function(r){return r.json()}).then(function(d){
var st=d.page.status;dot.style.background=colors[st]||colors.unknown;
text.textContent=s.getAttribute("data-"+st)||words[st]||words.unknown;}).catch(function(){dot.style.background=colors.unknown;text.textContent=s.getAttribute("data-unknown")||words.unknown;});}
load();setInterval(load,60000);document.addEventListener("visibilitychange",load);
})();`;
}
