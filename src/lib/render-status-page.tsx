import { serverLimits } from "./server-limits";
import { cache } from "react";
import { readFooterLinks } from "@/lib/page-customization";
import { setting } from "@/lib/settings";
import { EMAIL_HINT } from "@/lib/email-shape";
import { env } from "@/lib/env";
import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { pageUrl } from "@/lib/pages";
import { LockedPage } from "@/components/status/LockedPage";
import { PrivatePage, VIEWER_NOTICES } from "@/components/status/PrivatePage";
import {
  HistoryPageView,
  IncidentPageView,
  type SubpageLinks,
} from "@/components/status/IncidentPages";
import {
  BrandFrame,
  StatusPageView,
  type PageBranding,
} from "@/components/status/StatusPageView";
import { budgetTotals, describeBudget, errorBudget } from "@/lib/budget";
import { getSqlite } from "@/db";
import { clampRange, isRange } from "@/lib/ranges";
import { INCIDENT_ID } from "@/lib/subpages";
import { pageActivity } from "@/lib/limits";
import { isLocked, unlockCookieName, viewerUnlocked } from "@/lib/page-access";
import { NETWORK, viewerCookieName, viewerOf } from "@/lib/page-viewers";
import { edgeClientAddress } from "@/lib/trusted-proxies";
import { discordSubscribeEnabled } from "@/lib/discord-subscribe";
import { slackSubscribeEnabled } from "@/lib/slack-subscribe";
import { humanCheckFrame } from "@/lib/turnstile";
import { assetStamps } from "@/lib/page-assets";
import { cached } from "@/lib/cache";
import {
  incidentHistoryDays,
  incidentHistoryPage,
  monitorView,
  PAGE_INCIDENT_DAYS,
  pageDeploys,
  pageIncidents,
  publicIncident,
  stripIncidents,
  type PageWithMonitors,
} from "@/lib/status-data";

/** Once per request: the page and its metadata both ask. */
const pageAssetStamps = cache((pageId: string) => assetStamps(pageId));

/** The logo and favicon addresses under a page, with a stamp so a new upload shows at once. */
function assetUrls(
  page: PageWithMonitors,
  root: string,
): { logoUrl: string | null; faviconUrl: string | null } {
  const stamps = pageAssetStamps(page.id);
  const logoUrl = stamps.logo ? `${root}/logo?v=${stamps.logo}` : null;
  const faviconUrl = stamps.favicon
    ? `${root}/favicon?v=${stamps.favicon}`
    : logoUrl
      ? `${root}/favicon?v=${stamps.logo}`
      : null;
  return { logoUrl, faviconUrl };
}

export function statusPageMetadata(
  page: PageWithMonitors | undefined,
  basePath = "/",
  /** A page under the status page: its path from the page's root and its title. */
  sub: { path: string; title: string } | null = null,
): Metadata {
  // Absolute, so the app's "| StatOSS" template stays off customer pages.
  if (!page) return { title: { absolute: "Status page not found" } };
  const url = pageUrl(page).replace(/\/$/, "");
  const root = basePath === "/" ? "" : basePath;
  const { faviconUrl } = assetUrls(page, root);
  // A locked page's own words are behind the lock too.
  const description =
    (!isLocked(page) && page.description) || `Current status of ${page.name}`;
  // A locked page names nothing of what is behind the password.
  const title =
    sub && !isLocked(page)
      ? `${sub.title} | ${page.name} status`
      : `${page.name} status`;
  return {
    title: { absolute: title },
    description,
    alternates: {
      canonical: sub ? `${url}${sub.path}` : url,
      // A reader cannot send the password, so a locked page offers no feeds.
      ...(isLocked(page)
        ? {}
        : {
            types: {
              "application/rss+xml": `${url}/feed.xml`,
              "application/atom+xml": `${url}/feed.atom`,
            },
          }),
    },
    // No images: the app's own social card must not show up when a
    // customer's page is shared.
    openGraph: {
      title,
      description,
      siteName: page.name,
      images: [],
    },
    twitter: { card: "summary", title, description },
    ...(faviconUrl ? { icons: { icon: faviconUrl } } : {}),
    ...(page.noindex || isLocked(page)
      ? { robots: { index: false, follow: false } }
      : {}),
  };
}

/**
 * What the subscribe box says after one of its redirects. A notice that
 * ends the visit replaces the form; one the visitor can act on keeps it.
 */
const SUBSCRIBE_NOTICES: Record<string, { text: string; form: boolean }> = {
  sent: {
    text: "Check your inbox for a confirmation email, or Junk on Outlook and Hotmail. Updates start once you have confirmed.",
    form: false,
  },
  confirmed: {
    text: "Confirmed. You will get an email when something changes here.",
    form: false,
  },
  unsubscribed: {
    text: "Unsubscribed. No more emails from this page.",
    form: false,
  },
  address: { text: EMAIL_HINT, form: true },
  "no-mail": {
    text: "This server sends no email, so it cannot take an address. Use a feed or a chat channel.",
    form: true,
  },
  check: {
    text: "The browser check did not finish. Try again.",
    form: true,
  },
  wait: {
    text: "Too many sign-ups in a row. Try again in a few minutes.",
    form: true,
  },
  invalid: { text: "That link is not valid any more.", form: true },
  full: {
    text: "This page cannot take more subscribers right now.",
    form: false,
  },
  slack: {
    text: "Connected. Incident updates are posted in that channel.",
    form: false,
  },
  "slack-failed": { text: "Slack did not connect the channel.", form: true },
  discord: {
    text: "Connected. Incident updates are posted in that channel.",
    form: false,
  },
  "discord-failed": {
    text: "Discord did not connect the channel.",
    form: true,
  },
  channel: {
    text: "A message in the channel has the link to confirm. Updates start once it is opened.",
    form: false,
  },
  "channel-on": {
    text: "Confirmed. Incident updates are posted in that channel.",
    form: false,
  },
  "channel-already": {
    text: "That channel already gets updates from this page.",
    form: false,
  },
  "channel-url": {
    text: "Paste a Discord channel webhook or a Teams workflow URL.",
    form: true,
  },
  "channel-refused": {
    text: "The channel did not take the message. Check the URL and try again.",
    form: true,
  },
  private: {
    text: "Subscribe with an address that may see this page.",
    form: true,
  },
};

export type StatusSearchParams = Record<string, string | string[] | undefined>;

function brandingOf(page: PageWithMonitors, root: string): PageBranding {
  return {
    logoUrl: assetUrls(page, root).logoUrl,
    description: page.description,
    supportUrl: page.supportUrl,
    accent: page.accent,
    theme: page.theme,
    timezone: page.timezone,
    // Checked when saved; checked again here, since the CSS goes into the
    // page as it is and the links as addresses.
    customCss:
      page.customCss && !page.customCss.includes("<") ? page.customCss : null,
    footerLinks: page.footerLinks.filter(
      (link) => "value" in readFooterLinks([link]),
    ),
  };
}

/**
 * The password or sign-in screen when the page is locked and the visitor
 * may not see it yet, or who they are when they may (a private page's
 * viewer; null on an open or password page). A valid key in the address
 * of a password page is traded for the cookie first.
 */
async function lockScreen(
  page: PageWithMonitors,
  searchParams: StatusSearchParams,
  root: string,
  branding: PageBranding,
  /** The page under the status page being asked for ("/history"), or "" for the page. */
  next = "",
): Promise<{ screen: ReactNode } | { viewer: string | null }> {
  if (!isLocked(page)) return { viewer: null };
  const jar = await cookies();
  if (page.isPrivate) {
    const viewer = viewerOf(
      page,
      jar.get(viewerCookieName(page.id))?.value,
      edgeClientAddress(await headers()),
    );
    if (viewer !== null) return { viewer };
    const notice =
      typeof searchParams.viewer === "string"
        ? (VIEWER_NOTICES[searchParams.viewer] ?? null)
        : null;
    return {
      screen: (
        <BrandFrame branding={branding}>
          <PrivatePage
            name={page.name}
            logoUrl={branding.logoUrl}
            action={`${root}/unlock`}
            next={next}
            notice={notice}
            networks={page.viewerNetworks.length > 0}
            humanCheck={humanCheckFrame()}
            mailOn={env.smtp !== undefined}
          />
        </BrandFrame>
      ),
    };
  }
  const cookie = jar.get(unlockCookieName(page.id))?.value;
  const unlocked = viewerUnlocked(page, cookie, searchParams.key);
  // A valid key in the address opens the page, but the links on it would
  // drop the key; the unlock route trades it for the cookie first.
  if (unlocked && !viewerUnlocked(page, cookie, undefined))
    redirect(
      `${root}/unlock?key=${encodeURIComponent(String(searchParams.key))}${
        next ? `&next=${encodeURIComponent(next)}` : ""
      }`,
    );
  if (!unlocked)
    return {
      screen: (
        <BrandFrame branding={branding}>
          <LockedPage
            name={page.name}
            logoUrl={branding.logoUrl}
            action={`${root}/unlock`}
            next={next}
            wrong={
              searchParams.locked === "wrong" || searchParams.locked === "wait"
                ? searchParams.locked
                : null
            }
          />
        </BrandFrame>
      ),
    };
  return { viewer: null };
}

/** The footer's line for a private page's viewer, with the way out. */
function viewerLine(
  viewer: string | null,
  root: string,
): { label: string; signOut: string } | null {
  if (viewer === null) return null;
  return {
    label:
      viewer === NETWORK
        ? "Opened from your network."
        : `Signed in as ${viewer}.`,
    signOut: `${root}/unlock`,
  };
}

/**
 * Whether the footer says "Powered by StatOSS": the page's own switch, and
 * the poweredBy setting, which takes it off every page.
 */
function poweredBy(page: PageWithMonitors): boolean {
  return page.poweredBy && setting("poweredBy");
}

/** Where the pages under a status page are, seen from the visitor's address. */
function subpageLinks(
  page: PageWithMonitors,
  root: string,
  viewer: string | null,
): SubpageLinks {
  return {
    viewer: viewerLine(viewer, root),
    home: root === "" ? "/" : root,
    history: `${root}/history`,
    incidents: `${root}/incidents`,
    // Every open page has feeds, so the updates section is always there.
    updates: true,
    supportUrl: page.supportUrl,
    poweredBy: poweredBy(page),
    footerLinks: brandingOf(page, root).footerLinks,
  };
}

/** Shared by the /s/[slug] route and the host-based route. */
export async function renderStatusPage(
  page: PageWithMonitors,
  searchParams: StatusSearchParams,
  basePath: string,
) {
  const limits = serverLimits();
  const root = basePath === "/" ? "" : basePath;
  const branding = brandingOf(page, root);
  const lock = await lockScreen(page, searchParams, root, branding);
  if ("screen" in lock) return lock.screen;

  // The page opens on the owner's range; an address can ask for another.
  const home = clampRange(page.defaultRange, limits.historyDays);
  const asked = searchParams.range;
  const range = isRange(asked) ? clampRange(asked, limits.historyDays) : home;
  // Request-scoped Server Component: the caller has already awaited params,
  // so this timestamp is stable for the lifetime of this render.
  const now = Date.now();
  const deploys = page.showDeploys ? pageDeploys(page.id, range, now) : [];
  const monitors = page.monitors.map((m) =>
    monitorView(
      m,
      range,
      now,
      deploys,
      page.showLocations,
      true,
      limits.intervalSeconds,
      page.latencyLocations,
    ),
  );
  const activity = pageActivity(page, limits);
  const paused = !activity.pageActive
    ? "Checks on this page are paused."
    : activity.activeMonitors < activity.totalMonitors
      ? `Checks on ${activity.totalMonitors - activity.activeMonitors} of these monitors are paused.`
      : null;
  const subscribed = searchParams.subscribe;
  const checked = page.monitors.filter((m) => m.type !== "component");
  const budget =
    page.uptimeTarget !== null && checked.length > 0
      ? describeBudget(
          errorBudget(
            // The past 30 days, once a tick like the strips.
            cached(`${page.id}\0budget`, () =>
              budgetTotals(
                getSqlite(),
                checked.map((m) => m.id),
                now,
              ),
            ),
            page.uptimeTarget,
          ),
        )
      : null;
  return (
    <BrandFrame branding={branding}>
      <StatusPageView
        name={page.name}
        monitors={monitors}
        range={range}
        now={now}
        basePath={basePath}
        intervalSeconds={limits.intervalSeconds}
        historyDays={limits.historyDays}
        retentionDays={limits.retentionDays}
        paused={paused}
        budget={budget}
        incidents={pageIncidents(page.id, now)}
        incidentDays={PAGE_INCIDENT_DAYS}
        incidentsPath={`${root}/incidents`}
        historyPath={`${root}/history`}
        feeds={
          isLocked(page)
            ? null
            : {
                rss: `${root}/feed.xml`,
                atom: `${root}/feed.atom`,
                // A calendar app subscribes to a webcal address.
                calendar: `${pageUrl(page)
                  .replace(/\/$/, "")
                  .replace(/^https?:/, "webcal:")}/maintenance.ics`,
              }
        }
        home={home}
        foldGroups={page.foldGroups}
        overview={page.overview}
        overviewHidden={page.overviewHidden ?? []}
        poweredBy={poweredBy(page)}
        viewer={viewerLine(lock.viewer, root)}
        barIncidents={stripIncidents(page.id, range, now)}
        branding={branding}
        showDeploys={page.showDeploys}
        checksUrl={`${root}/checks`}
        vendorsCount={page.vendorsCount}
        subscribe={{
          action: `${root}/subscribe`,
          // A channel's members are not the page's viewers.
          slackAction:
            slackSubscribeEnabled() && !page.isPrivate
              ? `${root}/subscribe/slack`
              : null,
          discordAction:
            discordSubscribeEnabled() && !page.isPrivate
              ? `${root}/subscribe/discord`
              : null,
          channelAction: page.isPrivate ? null : `${root}/subscribe/channel`,
          channelHelp: `${env.appUrl.replace(/\/$/, "")}/docs/subscribers#discord`,
          email:
            lock.viewer !== null && lock.viewer !== NETWORK
              ? lock.viewer
              : null,
          emailOn: env.smtp !== undefined,
          humanCheck: humanCheckFrame(),
          notice:
            typeof subscribed === "string"
              ? (SUBSCRIBE_NOTICES[subscribed] ?? null)
              : null,
        }}
      />
    </BrandFrame>
  );
}

/**
 * One incident's own page, at /incidents/<id> under the status page. An
 * incident older than the page's history, or on another page, is not found.
 */
export async function renderIncidentPage(
  page: PageWithMonitors,
  incidentId: string,
  searchParams: StatusSearchParams,
  basePath: string,
) {
  if (!INCIDENT_ID.test(incidentId)) notFound();
  const limits = serverLimits();
  const root = basePath === "/" ? "" : basePath;
  const branding = brandingOf(page, root);
  const lock = await lockScreen(
    page,
    searchParams,
    root,
    branding,
    `/incidents/${incidentId}`,
  );
  if ("screen" in lock) return lock.screen;
  const now = Date.now();
  const view = publicIncident(
    page.id,
    incidentId,
    now,
    incidentHistoryDays(limits),
  );
  if (!view) notFound();
  return (
    <BrandFrame branding={branding}>
      <IncidentPageView
        name={page.name}
        logoUrl={branding.logoUrl}
        view={view}
        now={now}
        tz={page.timezone}
        links={subpageLinks(page, root, lock.viewer)}
      />
    </BrandFrame>
  );
}

/** The page's incident history by month, at /history under the status page. */
export async function renderHistoryPage(
  page: PageWithMonitors,
  searchParams: StatusSearchParams,
  basePath: string,
) {
  const limits = serverLimits();
  const root = basePath === "/" ? "" : basePath;
  const branding = brandingOf(page, root);
  const lock = await lockScreen(page, searchParams, root, branding, "/history");
  if ("screen" in lock) return lock.screen;
  const now = Date.now();
  const days = incidentHistoryDays(limits);
  const shown = incidentHistoryPage(
    page.id,
    now,
    days,
    page.timezone,
    Number(searchParams.page ?? 0),
  );
  const at = (n: number) => `${root}/history${n === 0 ? "" : `?page=${n}`}`;
  return (
    <BrandFrame branding={branding}>
      <HistoryPageView
        name={page.name}
        logoUrl={branding.logoUrl}
        months={shown.months}
        days={days}
        now={now}
        tz={page.timezone}
        links={subpageLinks(page, root, lock.viewer)}
        later={shown.later ? at(shown.page - 1) : null}
        earlier={shown.earlier ? at(shown.page + 1) : null}
        more={shown.more}
      />
    </BrandFrame>
  );
}

/**
 * The title an incident's page carries. A locked page gives none, so its
 * title and address say nothing about which incidents exist.
 */
export function incidentTitle(
  page: PageWithMonitors,
  incidentId: string,
): string | null {
  if (isLocked(page) || !INCIDENT_ID.test(incidentId)) return null;
  const view = publicIncident(
    page.id,
    incidentId,
    Date.now(),
    incidentHistoryDays(serverLimits()),
  );
  if (!view) return null;
  return `${view.kind === "maintenance" ? "Maintenance: " : ""}${view.title}`;
}
