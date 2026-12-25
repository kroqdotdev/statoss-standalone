import { NextResponse, type NextRequest } from "next/server";
import { intakeTarget } from "@/lib/intake-forward";
import { INCIDENT_PATH } from "@/lib/subpages";

/**
 * One server, many hostnames. Requests to the app's own host pass through.
 * Any other host is a status page: <slug>.<root domain> or a custom domain.
 * Those are rewritten to the /host route, which looks the page up.
 *
 * On the app's own host, "/" and the paths next to a page are rewritten to
 * the same route under the name "_app": it serves the front page chosen in
 * the settings (src/lib/status-page-host.ts), so a single page answers at
 * the root as it did before the dashboard existed, or sends "/" on to the
 * dashboard.
 *
 * With READ_ONLY=1 only reading is allowed: public pages, feeds and
 * badges. Anything that signs in, changes data or talks to a partner gets
 * a short "back in a moment" answer with a retry hint.
 */
/**
 * Next's trailing-slash redirect, made here instead (next.config.ts has
 * skipTrailingSlashRedirect): "/about/" goes to "/about", as before,
 * except the Sentry-compatible API under /api/0/, whose paths end in a
 * slash. The path keeps one leading slash, so "//evil.example/" stays on
 * this host.
 */
function slashRedirect(request: NextRequest): NextResponse | null {
  const { pathname } = request.nextUrl;
  if (pathname === "/" || !pathname.endsWith("/")) return null;
  if (pathname.startsWith("/api/0/")) return null;
  // A plain URL: a NextURL would put back the slash it was asked with.
  const url = new URL(request.nextUrl.href);
  url.pathname = `/${pathname.replace(/\/+$/, "").replace(/^[/\\]+/, "")}`;
  return NextResponse.redirect(url, 308);
}

/** The app's address, read here rather than from env.ts to keep the proxy light. */
function appUrl(): string {
  return (
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.BETTER_AUTH_URL ||
    "http://localhost:3000"
  ).replace(/\/+$/, "");
}

/** The host that serves the app itself, as APP_URL names it. */
function appHost(): string {
  const given = process.env.APP_HOST;
  if (given) return given.toLowerCase();
  try {
    return new URL(appUrl()).host.toLowerCase();
  } catch {
    return "localhost:3000";
  }
}

/**
 * Whether a host is the app's own: its address, localhost, or a bare IP
 * address, which no status page can have as its domain.
 */
export function isOwnHost(host: string, own = appHost()): boolean {
  const bare = bareHost(host);
  return (
    host === own ||
    bare === bareHost(own) ||
    bare === "localhost" ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(bare) ||
    bare.startsWith("[")
  );
}

/** A Host header without its port; an IPv6 literal keeps its brackets. */
function bareHost(host: string): string {
  return host.startsWith("[")
    ? host.replace(/\]:\d+$/, "]")
    : host.split(":")[0];
}

/** Whether the environment says which host is the app's. */
function hostGiven(): boolean {
  return Boolean(
    process.env.APP_HOST ||
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    process.env.BETTER_AUTH_URL,
  );
}

/**
 * A server that was not told its address answers as the app on every host
 * but those of its pages: <slug>.<root domain>, and the custom domains, which
 * src/db/index.ts looks up for it.
 */
function unclaimedHost(host: string): boolean {
  if (hostGiven()) return false;
  const root = process.env.ROOT_DOMAIN?.toLowerCase();
  if (root && host.endsWith(`.${root}`)) return false;
  const { __statossPageDomain: pageDomain } = globalThis as {
    __statossPageDomain?: (host: string) => boolean;
  };
  return pageDomain !== undefined && !pageDomain(host);
}

export function proxy(request: NextRequest) {
  const events = intakeTarget(request.nextUrl.pathname, request.nextUrl.search);
  if (events) return NextResponse.rewrite(events);
  const slash = slashRedirect(request);
  if (slash) return slash;
  const host = request.headers.get("host")?.toLowerCase() ?? "";
  const bare = bareHost(host);
  const { pathname } = request.nextUrl;
  const own = isOwnHost(host) || unclaimedHost(bare);
  // api.<root> takes alerts at PagerDuty's and Opsgenie's own paths; the
  // routes answer the read-only 503 themselves, so senders try again.
  const intake = intakeHost();
  if (intake !== null && bare === intake) return toIntake(request);
  const front = own && frontPath(pathname);
  if (process.env.READ_ONLY === "1" && !readable(request, own && !front)) {
    return moving();
  }
  // A heartbeat's old address, from before the API had one: jobs ping it on
  // whatever host the page had, so any host takes it.
  if (/^\/heartbeat\/[^/]+$/.test(pathname)) {
    const url = request.nextUrl.clone();
    url.pathname = `/api${pathname}`;
    return NextResponse.rewrite(url);
  }
  if (front) {
    const res = toPage(request, "_app");
    privateIfUnlocked(request, res);
    return res;
  }
  // Caddy's certificate question, the health probe and a prober that
  // reaches the app by its compose service name arrive under whatever host
  // they carry; every other API path belongs to the app's own host, so a
  // customer's domain is never an API origin.
  if (
    own ||
    pathname === "/api/health" ||
    pathname === "/api/live" ||
    pathname.startsWith("/api/domains/ask") ||
    pathname.startsWith("/api/prober/")
  ) {
    const res = NextResponse.next();
    if (pathname.startsWith("/s/")) privateIfUnlocked(request, res);
    return res;
  }
  // Only the page itself and what sits next to it are served on a page host.
  if (!pagePath(pathname)) return new NextResponse(null, { status: 404 });
  const res = toPage(request, bare);
  privateIfUnlocked(request, res);
  return res;
}

/** The host route for a page's own address, with the path and query kept. */
function toPage(request: NextRequest, host: string): NextResponse {
  const { pathname, search } = request.nextUrl;
  const url = request.nextUrl.clone();
  url.pathname = `/host/${host}${pathname === "/" ? "" : pathname}`;
  url.search = search;
  return NextResponse.rewrite(url);
}

/** A page's own path: "/", what sits next to it, an incident. */
function pagePath(pathname: string): boolean {
  return (
    pathname === "/" || PAGE_PATHS.has(pathname) || INCIDENT_PATH.test(pathname)
  );
}

/**
 * On the app's own host, the paths the front page answers. /unsubscribe
 * stays the app's: every subscriber mail links there, whichever page it
 * came from.
 */
export function frontPath(pathname: string): boolean {
  return pathname !== "/unsubscribe" && pagePath(pathname);
}

/**
 * A visitor who has unlocked a password-protected page carries its cookie.
 * What they see must never land in a shared cache, so the answer is marked
 * private here, before any cache in front of the app sees it.
 */
function privateIfUnlocked(request: NextRequest, res: NextResponse): void {
  const cookie = request.headers.get("cookie") ?? "";
  if (cookie.includes("statoss_unlock_"))
    res.headers.set("cache-control", "private, no-store");
}

/** Where senders send alerts: api.<root>, or nowhere without a root domain. */
export function intakeHost(): string | null {
  const root = process.env.ROOT_DOMAIN?.toLowerCase();
  return root ? `api.${root}` : null;
}

/**
 * The intake host's paths, as PagerDuty and Opsgenie name them, onto the
 * routes under /api/intake. A sender that is told the host appends these
 * itself: PagerDuty's JavaScript SDK takes a hostname and adds
 * /v2/enqueue, Alertmanager adds v2/alerts to Opsgenie's base URL.
 */
export function intakePath(pathname: string): string | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/v2/enqueue") return "/api/intake/pagerduty/v2/enqueue";
  if (path === "/v2/change/enqueue")
    return "/api/intake/pagerduty/v2/change/enqueue";
  if (path === "/generic/2010-04-15/create_event.json")
    return "/api/intake/pagerduty/v1";
  if (path === "/v2/alerts" || path.startsWith("/v2/alerts/"))
    return `/api/intake/opsgenie${path}`;
  if (/^\/v2\/heartbeats\/[^/]+\/ping$/.test(path))
    return `/api/intake/opsgenie${path}`;
  if (/^\/sentry\/[^/]+$/.test(path)) return `/api/intake${path}`;
  return null;
}

function toIntake(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  if (pathname === "/")
    return new NextResponse(
      `StatOSS takes alerts here in PagerDuty's and Opsgenie's formats. See ${appUrl()}/docs/on-call\n`,
      { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  const target = intakePath(pathname);
  if (target === null)
    return NextResponse.json(
      { message: "Not found." },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  const url = request.nextUrl.clone();
  url.pathname = target;
  return NextResponse.rewrite(url);
}

/** Paths a page serves besides itself; each has a route under /host/[host], as does INCIDENT_PATH. */
const PAGE_PATHS = new Set([
  "/status.json",
  "/badge.svg",
  "/badge.json",
  "/feed.xml",
  "/feed.atom",
  "/maintenance.ics",
  "/widget.js",
  "/logo",
  "/favicon",
  "/checks",
  "/subscribe",
  "/subscribe/slack",
  "/subscribe/channel",
  "/subscribe/discord",
  "/confirm",
  "/unsubscribe",
  "/unlock",
  "/mcp",
  "/llms.txt",
  "/history",
  "/deploys",
]);

/** On the app host, what READ_ONLY refuses: it all writes or signs in. */
const WRITING_PREFIXES = [
  "/app",
  "/unsubscribe",
  "/subscription",
  "/heartbeat",
  "/api/heartbeat",
  // On-call: alerts from senders, and Pushover's acknowledgements.
  "/api/intake",
  "/api/alerts",
  "/alerts/act",
  "/api/auth",
  "/api/prober",
  "/api/domains",
  "/api/slack",
  "/api/discord",
  // A private page's viewer signing in through single sign-on.
  "/api/viewers",
  "/login",
  "/signup",
  "/invite",
  "/check-email",
  "/forgot-password",
  "/reset-password",
  // An IT admin setting up a team's single sign-on from its link.
  "/sso",
  // An MCP client's sign-in: the consent page stores the client and may
  // make the person's team, and the token and revoke endpoints write.
  "/oauth",
];

/** Whether a request can be answered from a read-only copy. */
export function readable(request: NextRequest, own: boolean): boolean {
  // The public MCP endpoint takes POST but only reads.
  if (!own && request.nextUrl.pathname === "/mcp" && request.method === "POST")
    return true;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  const { pathname } = request.nextUrl;
  if (pathname === "/api/health" || pathname === "/api/live") return true;
  // GET /unlock trades a ?key= for the cookie, which writes nothing, but a
  // private page's hand-over after single sign-on spends a token.
  if (
    pathname.endsWith("/unlock") &&
    request.nextUrl.searchParams.has("handoff")
  )
    return false;
  if (!own) return pathname !== "/confirm" && pathname !== "/unsubscribe";
  return !WRITING_PREFIXES.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

function moving(): NextResponse {
  return new NextResponse(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Back in a moment</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#17191c;background:#f7f7f5}main{max-width:32rem;margin:18vh auto;padding:0 1.5rem}h1{font-size:1.6rem;margin:0 0 .5rem}p{color:#6b7078;margin:0}</style>
<main><h1>Back in a moment.</h1><p>This server only reads for now. Status pages keep working; signing in and making changes will be back shortly. This page retries by itself.</p></main>
<script>setTimeout(function(){location.reload()},30000)</script>`,
    {
      status: 503,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "retry-after": "30",
        "cache-control": "no-store",
      },
    },
  );
}

export const config = {
  matcher: [
    "/((?!_next/|favicon.ico|icon.svg|apple-icon.png|manifest.webmanifest|images/|robots.txt|sitemap.xml).*)",
  ],
};
