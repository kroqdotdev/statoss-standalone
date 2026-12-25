import { createHash } from "node:crypto";
import { EMAIL_SHAPE } from "./email-shape";
import { subpagePath } from "./subpages";
import { getDrizzle, getSqlite } from "@/db";
import { confirmWithRoom, hasRoom } from "./subscriber-room";
import { env } from "./env";
import { pageUrl } from "./pages";
import { plainPage } from "./plain-page";
import {
  isLocked,
  requestUnlocked,
  requestViewer,
  unlockCookie,
  verifyPassword,
} from "./page-access";
import {
  mayView,
  mintViewerToken,
  NETWORK,
  networkOpens,
  normalEmail,
  noteSignIn,
  takeViewerToken,
  viewerCookie,
  viewerCookieCleared,
  viewerSsoProvider,
} from "./page-viewers";
import { sendViewerLink } from "./viewer-mail";
import { rateLimited, rateRefund } from "./api";
import { mayMail } from "./mail-guard";
import {
  humanCheckFrame,
  TURNSTILE_FIELD,
  verifyHumanCheck,
} from "./turnstile";
import { edgeClientAddress, visitorKey } from "./trusted-proxies";
import { checkDetail, detailWindow } from "./check-detail";
import {
  signSlackState,
  slackAuthorizeUrl,
  slackSubscribeEnabled,
} from "./slack-subscribe";
import {
  discordAuthorizeUrl,
  discordSubscribeEnabled,
  signDiscordState,
} from "./discord-subscribe";
import {
  channelConfirmPayload,
  channelFacts,
  channelKindOf,
  channelLimitKey,
  channelSubscriber,
  channelWelcomePayload,
  dropChannelSubscriber,
  insertChannelSubscriber,
  postToChannel,
} from "./channel-subscribe";
import { handleMcp } from "./mcp";
import { publicTools } from "./mcp-tools";
import { assetHeaders, getAsset, type AssetKind } from "./page-assets";
import {
  badgeJson,
  badgeSvg,
  feedAtom,
  feedXml,
  badgeOverall,
  badgeStale,
  maintenanceIcs,
  statusJson,
  widgetJs,
} from "./public-feeds";
import type { PageWithMonitors } from "./status-data";
import { startSubscription } from "./subscriber-ops";
import {
  removeSubscriber,
  RESEND_AFTER_MS,
  subscriberByToken,
  subscriberLinks,
} from "./subscribers";

/**
 * The route handlers that live next to a public page: status.json, the
 * badge, the feed, the widget, and the subscribe flow. Each exists twice,
 * under /s/[slug] and under the host route, so the handlers are built here
 * from a page lookup and the address visitors came in on.
 */
export interface PageRouteContext {
  /** The page for this request, or undefined for a 404. */
  page: PageWithMonitors | undefined;
  /** Where the page is for the visitor, without a trailing slash. */
  base: string;
}

const CORS = { "access-control-allow-origin": "*" };

/** Who is asking, for the per-visitor rate limits. */
function clientKey(request: Request): string {
  return visitorKey(request);
}

function notFound(): Response {
  return new Response("Not found", { status: 404 });
}

/** What a locked page's feeds answer without the cookie or the key. */
function locked(page?: { isPrivate: boolean }): Response {
  return new Response(
    page?.isPrivate
      ? "This page is private."
      : "This page is password-protected.",
    {
      status: 403,
      headers: { ...CORS, "cache-control": "no-store" },
    },
  );
}

/** Cache headers for something behind a password: never shared. */
function cacheFor(page: PageWithMonitors, seconds: number): string {
  return isLocked(page) ? "private, no-store" : `public, max-age=${seconds}`;
}

export function statusJsonResponse(
  ctx: PageRouteContext,
  request: Request,
): Response {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  return Response.json(statusJson(ctx.page, Date.now()), {
    headers: { ...CORS, "cache-control": cacheFor(ctx.page, 30) },
  });
}

export function badgeSvgResponse(
  ctx: PageRouteContext,
  request: Request,
): Response {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  const label = new URL(request.url).searchParams.get("label") ?? "status";
  const now = Date.now();
  return new Response(
    badgeSvg(
      badgeOverall(ctx.page, now),
      label.slice(0, 40),
      badgeStale(ctx.page, now),
    ),
    {
      headers: {
        ...CORS,
        "content-type": "image/svg+xml; charset=utf-8",
        "cache-control": cacheFor(ctx.page, 60),
      },
    },
  );
}

export function badgeJsonResponse(
  ctx: PageRouteContext,
  request: Request,
): Response {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  const label = new URL(request.url).searchParams.get("label") ?? "status";
  const now = Date.now();
  return Response.json(
    badgeJson(
      badgeOverall(ctx.page, now),
      label.slice(0, 40),
      badgeStale(ctx.page, now),
    ),
    { headers: { ...CORS, "cache-control": cacheFor(ctx.page, 60) } },
  );
}

export function feedResponse(
  ctx: PageRouteContext,
  request: Request,
  format: "rss" | "atom" = "rss",
): Response {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  const now = Date.now();
  return new Response(
    format === "atom" ? feedAtom(ctx.page, now) : feedXml(ctx.page, now),
    {
      headers: {
        "content-type": `application/${format === "atom" ? "atom" : "rss"}+xml; charset=utf-8`,
        "cache-control": cacheFor(ctx.page, 300),
      },
    },
  );
}

/** The page's maintenance as a calendar a visitor subscribes to. */
export function calendarResponse(
  ctx: PageRouteContext,
  request: Request,
): Response {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  return new Response(maintenanceIcs(ctx.page, Date.now()), {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": 'inline; filename="maintenance.ics"',
      "cache-control": cacheFor(ctx.page, 300),
    },
  });
}

/** The widget script is the same for every page; only its status.json is gated. */
export function widgetResponse(ctx: PageRouteContext): Response {
  if (!ctx.page) return notFound();
  return new Response(widgetJs(), {
    headers: {
      ...CORS,
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}

/** The page's logo or favicon, from the database. A locked page still shows its logo on the unlock form. */
export function assetResponse(
  ctx: PageRouteContext,
  kind: AssetKind,
  request?: Request,
): Response {
  if (!ctx.page) return notFound();
  const row =
    getAsset(ctx.page.id, kind) ??
    (kind === "favicon" ? getAsset(ctx.page.id, "logo") : undefined);
  if (!row) return notFound();
  const version = request ? new URL(request.url).searchParams.get("v") : null;
  return new Response(new Uint8Array(row.data), {
    headers: assetHeaders(row, version),
  });
}

/** POST from the unlock form: the right password sets the cookie. */
export async function unlockResponse(
  ctx: PageRouteContext,
  request: Request,
): Promise<Response> {
  if (!ctx.page) return notFound();
  if (ctx.page.isPrivate) return viewerResponse(ctx, ctx.page, request);
  // Where the visitor was going: the page, or an incident or the history under it.
  const form =
    request.method === "POST"
      ? await request.formData().catch(() => null)
      : null;
  const next = subpagePath(
    form ? form.get("next") : new URL(request.url).searchParams.get("next"),
  );
  const to = (query = "") => pageHref(ctx.base, query, next);
  if (!isLocked(ctx.page)) return Response.redirect(to(), 303);
  const opened = () =>
    new Response(null, {
      status: 303,
      headers: {
        location: to(),
        "set-cookie": unlockCookie(ctx.page!, ctx.base.startsWith("https")),
        "cache-control": "no-store",
      },
    });
  // A visitor who arrived with a valid ?key= is sent here to trade it for
  // the cookie, so the range links and the subscribe form keep working.
  if (request.method === "GET")
    return requestUnlocked(ctx.page, request)
      ? opened()
      : Response.redirect(to(), 303);
  // Each try costs a scrypt on the server, so one visitor gets thirty a
  // minute on a page, and a page as a whole two hundred: enough for anyone
  // who knows the password, too few to guess one, and one visitor's tries
  // do not shut the page for the others.
  const now = Date.now();
  if (
    rateLimited(`unlock:${ctx.page.id}:${clientKey(request)}`, now, 4) ||
    rateLimited(`unlock:${ctx.page.id}`, now, 0.6)
  )
    return Response.redirect(to("locked=wait"), 303);
  const password = String(form?.get("password") ?? "");
  if (!password || !verifyPassword(password, ctx.page.passwordHash ?? ""))
    return Response.redirect(to("locked=wrong"), 303);
  return opened();
}

/**
 * Sign-in links one visitor may ask a private page for, one visitor across
 * every page, and a page as a whole. A page's viewers sign in once a month
 * each; these leave room for that and stop a script making us mail.
 */
export const VIEWER_LINKS_PER_VISITOR = { limit: 5, windowMs: 10 * 60_000 };
export const VIEWER_LINKS_PER_VISITOR_ALL = {
  limit: 10,
  windowMs: 60 * 60_000,
};
export const VIEWER_LINKS_PER_PAGE = { limit: 100, windowMs: 60 * 60_000 };

/**
 * A private page's way in, on the unlock path, which the edge never
 * caches. The sign-in screen posts an address here: someone the page
 * allows gets a link by email (or goes through the team's single sign-on), and everyone gets the same answer, so the form says
 * nothing about who may see the page. The link lands here as a GET that
 * shows a button, since mail scanners follow links; the button spends it
 * and sets the viewer's cookie. Also here: a way in from one of the
 * page's networks, the hand-over after single sign-on, and signing out.
 */
async function viewerResponse(
  ctx: PageRouteContext,
  page: PageWithMonitors,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const form =
    request.method === "POST"
      ? await request.formData().catch(() => null)
      : null;
  // The link's button posts back to its own address, next and all.
  const next = subpagePath(form?.get("next") ?? url.searchParams.get("next"));
  const to = (query = "") => pageHref(ctx.base, query, next);
  const secure = ctx.base.startsWith("https");
  const db = getDrizzle();
  const now = Date.now();
  const opened = (who: string) => {
    if (who !== NETWORK) noteSignIn(db, page.id, who, now);
    return new Response(null, {
      status: 303,
      headers: {
        location: to(),
        "set-cookie": viewerCookie(page, who, secure, now),
        "cache-control": "no-store",
      },
    });
  };
  // Spends a link or a hand-over, if its address may still see the page.
  const spend = (token: string) => {
    const who = takeViewerToken(db, page.id, token, now);
    return who !== null && mayView(db, page, who)
      ? opened(who)
      : Response.redirect(to("viewer=expired"), 303);
  };

  if (request.method !== "POST") {
    const link = url.searchParams.get("link");
    if (link)
      return plainPage(
        {
          title: `${page.name} status`,
          body: "This browser stays signed in for 30 days.",
          token: link,
          button: "Open the page",
        },
        200,
      );
    const handoff = url.searchParams.get("handoff");
    if (handoff) return spend(handoff);
    return Response.redirect(to(), 303);
  }

  if (form?.get("signout"))
    return new Response(null, {
      status: 303,
      headers: {
        location: to(),
        "set-cookie": viewerCookieCleared(page.id, secure),
        "cache-control": "no-store",
      },
    });
  const token = form?.get("token");
  if (typeof token === "string" && token)
    // The button is on this page's own address; another site cannot sign
    // a visitor in as someone else by posting a token of its own.
    return fromOwnSite(request)
      ? spend(token)
      : Response.redirect(to("viewer=expired"), 303);
  if (form?.get("network"))
    return networkOpens(page, edgeClientAddress(request.headers))
      ? opened(NETWORK)
      : Response.redirect(to("viewer=network"), 303);

  // Without SMTP no sign-in link could be sent.
  if (!env.smtp) return Response.redirect(to("viewer=no-mail"), 303);
  const email = normalEmail(String(form?.get("email") ?? ""));
  if (!EMAIL_SHAPE.test(email) || email.length > 254)
    return Response.redirect(to("viewer=address"), 303);
  // The visitor's own budgets here; the page's is spent only on mail that
  // goes, below, so tries that pass no check cannot use it up.
  const visitor = clientKey(request);
  if (
    rateLimited(
      `viewer:${page.id}:${visitor}`,
      now,
      1,
      VIEWER_LINKS_PER_VISITOR,
    ) ||
    rateLimited(
      `viewer-visitor:${visitor}`,
      now,
      1,
      VIEWER_LINKS_PER_VISITOR_ALL,
    )
  )
    return Response.redirect(to("viewer=wait"), 303);
  if (
    humanCheckFrame() &&
    (await verifyHumanCheck(
      String(form?.get(TURNSTILE_FIELD) ?? "") || null,
    )) === "failed"
  )
    return Response.redirect(to("viewer=check"), 303);
  // An address at the team's single sign-on domain goes there, allowed or
  // not, so where the form sends someone says nothing about the list.
  if (viewerSsoProvider(db, page, email) !== null) {
    const app = env.appUrl.replace(/\/$/, "");
    const query = new URLSearchParams({ page: page.id, from: ctx.base });
    if (next) query.set("next", next);
    return Response.redirect(`${app}/api/viewers/sso?${query}`, 303);
  }
  // Past the page's hour of links the answer is the same, so it says
  // nothing about who is on the list.
  if (
    mayView(db, page, email) &&
    !rateLimited(`viewer-page:${page.id}`, now, 1, VIEWER_LINKS_PER_PAGE) &&
    mayMail("viewer", email, now, page.userId)
  ) {
    const link = mintViewerToken(db, page.id, email, now);
    sendViewerLink(page, ctx.base, email, link, next).catch((err: unknown) =>
      console.error("[viewers] sign-in link failed", err),
    );
  }
  return Response.redirect(to("viewer=sent"), 303);
}

/**
 * Whether a POST came from a page on the same site: the browser says so
 * (Sec-Fetch-Site), or failing that the Origin matches.
 */
function fromOwnSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin" || site === "none";
  const origin = request.headers.get("origin");
  return origin === null || origin === new URL(request.url).origin;
}

/**
 * The page's own address with a query, or a page under it ("/history").
 * A host base is an origin and needs the slash; a /s/ base already ends in
 * the slug, and a slash there would cost a second redirect to take it off.
 */
export function pageHref(base: string, query = "", sub = ""): string {
  const path = sub
    ? `${base.replace(/\/$/, "")}${sub}`
    : base.endsWith("/") || /\/s\/[^/]+$/.test(base)
      ? base
      : `${base}/`;
  return query ? `${path}?${query}` : path;
}

/** Back to the page, landed on the subscribe box so the notice is in view. */
function back(ctx: PageRouteContext, notice: string): Response {
  return Response.redirect(
    `${pageHref(ctx.base, `subscribe=${notice}`)}#updates`,
    303,
  );
}

/**
 * Sign-ups one visitor may send a page and all pages before the form stops
 * sending confirmations. Every confirmation is mail from our account, so a
 * script posting made-up addresses is held to these, to the browser check,
 * to three confirmations an hour per inbox and to the mail guard's hourly
 * brake; a page itself takes as many visitors as come.
 */
export const SIGNUPS_PER_VISITOR = { limit: 5, windowMs: 10 * 60_000 };
export const SIGNUPS_PER_VISITOR_ALL = { limit: 10, windowMs: 60 * 60_000 };
/**
 * Trips to Slack's or Discord's consent screen, and back, one visitor makes
 * in ten minutes: each way back has this server trade a code with their
 * API under our app's name, which nobody should be able to do in a loop.
 */
export const OAUTH_TRIPS = { limit: 10, windowMs: 10 * 60_000 };

/** Confirmation messages one Discord or Teams channel gets, across pages. */
const CHANNEL_ASKS = { limit: 3, windowMs: 60 * 60_000 };
/** Pastes of one address, signature and all, taken or refused, across pages. */
const CHANNEL_TRIES = { limit: 10, windowMs: 60 * 60_000 };

/**
 * The monitors a visitor ticked, of the page's own. A tick for every one,
 * or none, means the whole page: an empty list.
 */
function tickedMonitors(
  page: PageWithMonitors,
  form: FormData | null,
): { chosen: PageWithMonitors["monitors"]; monitorIds: string[] } {
  const ticked = new Set((form?.getAll("monitorIds") ?? []).map(String));
  const chosen = page.monitors.filter((m) => ticked.has(m.id));
  return {
    chosen,
    monitorIds:
      chosen.length === 0 || chosen.length === page.monitors.length
        ? []
        : chosen.map((m) => m.id),
  };
}

/**
 * The limits and the browser check every sign-up passes, an address or a
 * channel: null when it may go ahead, or the notice to go back with.
 */
async function signUpRefused(
  ctx: PageRouteContext & { page: PageWithMonitors },
  request: Request,
  form: FormData | null,
  now: number,
): Promise<string | null> {
  // The visitor's own budgets first, so one of them cannot use up the
  // page's or everyone's.
  const visitor = clientKey(request);
  if (
    rateLimited(
      `subscribe:${ctx.page.id}:${visitor}`,
      now,
      1,
      SIGNUPS_PER_VISITOR,
    ) ||
    rateLimited(`subscribe-visitor:${visitor}`, now, 1, SIGNUPS_PER_VISITOR_ALL)
  )
    return "wait";
  // A person, not a script, when the server checks. Cloudflare out of
  // reach lets the sign-up through; the limits still hold.
  if (
    humanCheckFrame() &&
    (await verifyHumanCheck(
      String(form?.get(TURNSTILE_FIELD) ?? "") || null,
    )) === "failed"
  )
    return "check";
  return null;
}

/** POST from the subscribe box: records the address and sends the confirmation. */
export async function subscribeResponse(
  ctx: PageRouteContext,
  request: Request,
): Promise<Response> {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  // Without SMTP no confirmation could be sent, so no address is taken.
  if (!env.smtp) return back(ctx, "no-mail");
  const form = await request.formData().catch(() => null);
  const email = String(form?.get("email") ?? "").trim();
  if (!EMAIL_SHAPE.test(email) || email.length > 254)
    return back(ctx, "address");
  // A private page's subscribers are people who may see it, signed in.
  if (
    ctx.page.isPrivate &&
    (requestViewer(ctx.page, request) === null ||
      !mayView(getDrizzle(), ctx.page, email))
  )
    return back(ctx, "private");
  const now = Date.now();
  const refused = await signUpRefused(
    { ...ctx, page: ctx.page },
    request,
    form,
    now,
  );
  if (refused) return back(ctx, refused);
  const { chosen, monitorIds } = tickedMonitors(ctx.page, form);
  const started = startSubscription(
    getDrizzle(),
    ctx.page,
    email,
    monitorIds,
    monitorIds.length > 0 ? chosen.map((m) => m.name) : [],
    now,
  );
  if (started.status === "full") return back(ctx, "full");
  // An address that has had its few confirmations for now gets none, and
  // the same answer, so the form cannot be used to flood someone's inbox.
  if (started.status === "confirm" && !started.held)
    started
      .send()
      .catch((err: unknown) =>
        console.error("[subscribers] confirmation failed", err),
      );
  // "already" gets the same answer, so the form cannot be used to test addresses.
  return back(ctx, "sent");
}

/**
 * POST from "Add to Slack": sends the visitor to Slack to pick a channel.
 * What they ticked rides along in the signed state and comes back to
 * /api/slack/callback, which records the channel.
 */
export async function slackStartResponse(
  ctx: PageRouteContext,
  request: Request,
): Promise<Response> {
  if (!ctx.page) return notFound();
  // A channel's members are not a private page's viewers.
  if (!slackSubscribeEnabled() || ctx.page.isPrivate) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  if (
    rateLimited(`oauth-start:${clientKey(request)}`, Date.now(), 1, OAUTH_TRIPS)
  )
    return back(ctx, "wait");
  const form = await request.formData().catch(() => null);
  const { monitorIds } = tickedMonitors(ctx.page, form);
  const state = signSlackState({ pageId: ctx.page.id, monitorIds }, Date.now());
  return Response.redirect(slackAuthorizeUrl(state), 303);
}

/**
 * POST from "Add to Discord": sends the visitor to Discord to pick a server
 * and a channel. What they ticked rides along in the signed state and
 * comes back to /api/discord/callback, which records the channel.
 */
export async function discordStartResponse(
  ctx: PageRouteContext,
  request: Request,
): Promise<Response> {
  if (!ctx.page) return notFound();
  // A channel's members are not a private page's viewers.
  if (!discordSubscribeEnabled() || ctx.page.isPrivate) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  if (
    rateLimited(`oauth-start:${clientKey(request)}`, Date.now(), 1, OAUTH_TRIPS)
  )
    return back(ctx, "wait");
  const form = await request.formData().catch(() => null);
  const { monitorIds } = tickedMonitors(ctx.page, form);
  const state = signDiscordState(
    { pageId: ctx.page.id, monitorIds },
    Date.now(),
  );
  return Response.redirect(discordAuthorizeUrl(state), 303);
}

/**
 * POST from "Add channel": a Discord webhook or a Teams workflow the
 * visitor pasted. The channel gets a message with the link to confirm, as
 * an address gets an email, and counts once it is confirmed. Only those
 * two kinds of address are posted to, so the box cannot make us post to
 * any URL someone types.
 */
export async function channelSubscribeResponse(
  ctx: PageRouteContext,
  request: Request,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  if (!ctx.page) return notFound();
  // A channel's members are not a private page's viewers.
  if (ctx.page.isPrivate) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  const form = await request.formData().catch(() => null);
  const url = String(form?.get("channelUrl") ?? "").trim();
  const kind = url.length <= 2048 ? channelKindOf(url) : null;
  if (!kind) return back(ctx, "channel-url");
  const now = Date.now();
  const refused = await signUpRefused(
    { ...ctx, page: ctx.page },
    request,
    form,
    now,
  );
  if (refused) return back(ctx, refused);
  const facts = await channelFacts(kind, url, fetchFn);
  if (!facts) return back(ctx, "channel-refused");
  const db = getDrizzle();
  const existing = channelSubscriber(db, ctx.page.id, kind, url, facts.key);
  if (existing?.confirmedAt != null) return back(ctx, "channel-already");
  // A second paste soon after the first posts no second message.
  if (existing && now - existing.createdAt.getTime() < RESEND_AFTER_MS)
    return back(ctx, "channel");
  if (!hasRoom(db, ctx.page.id)) return back(ctx, "full");
  // One channel is asked at most three times an hour, whatever the page,
  // as one inbox gets at most three confirmation emails. The ask is
  // charged before the message goes, so two pastes at once cannot both
  // slip under, and given back when the channel refuses it, so an address
  // without its signature cannot use the three up. One address, signature
  // and all, is tried ten times an hour at most, so a refused one does not
  // knock without end; that count is the address's own, so guesses at a
  // workflow's signature cannot lock the real one out.
  const hashed = (key: string) =>
    createHash("sha256").update(key).digest("base64url");
  const asks = `subscribe-channel:${hashed(channelLimitKey(kind, url, facts))}`;
  const tries = `subscribe-channel-tries:${hashed(facts.key ?? url)}`;
  if (rateLimited(tries, now, 1, CHANNEL_TRIES)) return back(ctx, "wait");
  if (rateLimited(asks, now, 1, CHANNEL_ASKS)) {
    rateRefund(asks, now, CHANNEL_ASKS);
    return back(ctx, "wait");
  }
  const { monitorIds } = tickedMonitors(ctx.page, form);
  const row = insertChannelSubscriber(db, {
    pageId: ctx.page.id,
    kind,
    url,
    facts,
    monitorIds,
    now,
  });
  const target = { name: ctx.page.name, url: pageUrl(ctx.page) };
  const posted = await postToChannel(
    kind,
    url,
    channelConfirmPayload(
      kind,
      target,
      subscriberLinks(target.url, row.token).confirm,
    ),
    fetchFn,
  );
  if (!posted.ok) {
    // An earlier paste still waiting for its link is left as it was.
    rateRefund(asks, now, CHANNEL_ASKS);
    dropChannelSubscriber(db, row.id);
    return back(ctx, "channel-refused");
  }
  // The new message's link is the one that works now.
  if (existing) dropChannelSubscriber(db, existing.id);
  return back(ctx, "channel");
}

/**
 * The link in the confirmation email. GET shows a button, since mail
 * scanners open links and would otherwise subscribe whoever someone typed
 * in; the button POSTs, and the address is confirmed.
 */
export async function confirmResponse(
  ctx: PageRouteContext,
  request: Request,
): Promise<Response> {
  if (!ctx.page) return notFound();
  let token = new URL(request.url).searchParams.get("token") ?? "";
  if (request.method !== "POST") {
    const found = subscriberByToken(getDrizzle(), token);
    // An address, or a channel pasted on the page, is confirmed by a link;
    // a channel's address is a secret URL and is never shown.
    const channel = found?.kind === "discord" || found?.kind === "teams";
    if (
      !found ||
      found.pageId !== ctx.page.id ||
      (found.kind !== "email" && !channel)
    )
      return back(ctx, "invalid");
    return plainPage(
      {
        title: `Get updates from ${ctx.page.name}?`,
        body: channel
          ? `${found.label ?? "This channel"} will get a message about incidents, planned maintenance and recoveries on the ${ctx.page.name} status page.`
          : `${found.email} will get an email about incidents, planned maintenance and recoveries on the ${ctx.page.name} status page.`,
        token,
        button: "Confirm",
      },
      200,
    );
  }
  if (!token) {
    const form = await request.formData().catch(() => null);
    token = String(form?.get("token") ?? "");
  }
  const found = token ? subscriberByToken(getDrizzle(), token) : null;
  // Only this page's own sign-ups: a token from another page confirms
  // nothing here.
  if (!found || found.pageId !== ctx.page.id) return back(ctx, "invalid");
  const wasConfirmed = found.confirmedAt != null;
  const outcome = confirmWithRoom(getDrizzle(), token, Date.now());
  if (outcome.status === "invalid" || outcome.pageId !== ctx.page.id)
    return back(ctx, "invalid");
  if (
    outcome.status === "confirmed" &&
    (found.kind === "discord" || found.kind === "teams")
  ) {
    // The channel reads that it is on, with the way off; once.
    if (!wasConfirmed) {
      const target = {
        name: ctx.page.name,
        url: pageUrl(ctx.page),
      };
      await postToChannel(
        found.kind,
        found.email,
        channelWelcomePayload(
          found.kind,
          target,
          subscriberLinks(target.url, token).unsubscribe,
        ),
      );
    }
    return back(ctx, "channel-on");
  }
  return back(ctx, outcome.status);
}

/** GET from the email footer, or POST for one-click unsubscribe. */
export async function unsubscribeResponse(
  ctx: PageRouteContext,
  request: Request,
): Promise<Response> {
  if (!ctx.page) return notFound();
  const url = new URL(request.url);
  let token = url.searchParams.get("token") ?? "";
  // A link in older mail: GET must not act, since mail scanners follow
  // links. The button page on the app host asks first.
  if (request.method !== "POST")
    return Response.redirect(
      `${env.appUrl.replace(/\/$/, "")}/unsubscribe?token=${encodeURIComponent(token)}`,
      303,
    );
  if (!token) {
    const form = await request.formData().catch(() => null);
    token = String(form?.get("token") ?? "");
  }
  // Only this page's own addresses, so a link under one page cannot remove
  // a subscriber of another.
  const found = subscriberByToken(getDrizzle(), token);
  if (found && found.pageId === ctx.page.id)
    removeSubscriber(getDrizzle(), token);
  return new Response(null, { status: 200 });
}

/** The public MCP endpoint next to a page: three read-only tools, no key. */
export async function mcpResponse(
  ctx: PageRouteContext,
  request: Request,
): Promise<Response> {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  const pageId = ctx.page.id;
  return handleMcp(
    request,
    publicTools(ctx.page),
    {
      name: `${ctx.page.name} status`,
      version: "1",
      instructions: `Read-only status of ${ctx.page.name}. get_status is the place to start.`,
    },
    // No key to count against: the page as a whole gets the API's budget,
    // so a loop of batches cannot keep the box scanning check history.
    (n) => rateLimited(`page:${pageId}`, Date.now(), n),
    // The same list for every visitor of a public page; a locked page's
    // answers are for those who unlocked it.
    {
      scope:
        ctx.page.passwordHash === null && !ctx.page.isPrivate
          ? "public"
          : "private",
    },
  );
}

/**
 * GET from the drawer on a strip: the checks behind one bar. Behind the
 * page's password like everything else, and on the page's budget, so a
 * loop cannot keep the box scanning check history.
 */
export function checksResponse(
  ctx: PageRouteContext,
  request: Request,
): Response {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  const asked = detailWindow(new URL(request.url).searchParams);
  const monitor = ctx.page.monitors.find((m) => m.id === asked?.monitorId);
  if (!asked || !monitor || monitor.type === "component") return notFound();
  // A budget of its own, four times the API's: a page in trouble is when
  // many visitors open bars at once, and they must not use up the page's
  // MCP allowance, nor it theirs.
  if (
    rateLimited(`checks:${ctx.page.id}:${clientKey(request)}`, Date.now(), 2) ||
    rateLimited(`checks:${ctx.page.id}`, Date.now(), 0.1)
  )
    return new Response("Too many requests.", {
      status: 429,
      headers: { "retry-after": "60", "cache-control": "no-store" },
    });
  return Response.json(
    checkDetail(getSqlite(), monitor, asked.from, asked.to, {
      // A stored error can name a host, an address or a port the page does
      // not show; visitors get the words the page already uses for it.
      rawErrors: false,
      locations: ctx.page.showLocations,
    }),
    {
      headers: { "cache-control": "private, max-age=20" },
    },
  );
}

/** A short text file that tells a language model what is here and where the machine-readable parts are. */
export function llmsResponse(
  ctx: PageRouteContext,
  request: Request,
): Response {
  if (!ctx.page) return notFound();
  if (!requestUnlocked(ctx.page, request)) return locked(ctx.page);
  const page = ctx.page;
  const base = ctx.base;
  const monitors = page.monitors
    .map(
      (m) => `- ${m.name}${m.groupName ? ` (${m.groupName})` : ""}, ${m.type}`,
    )
    .join("\n");
  const text = `# ${page.name} status

> ${page.description ?? `The current status of ${page.name}, updated as every check runs.`}

This is a StatOSS status page. Read it as a machine through the links below rather than scraping the HTML.
${
  isLocked(page)
    ? `
The page is ${page.isPrivate ? "private" : "password-protected"}. Every link below answers 403 without \`?key=<key>\`, the key the page's owner shares.
`
    : ""
}
- Status as JSON: ${base}/status.json
- Incidents as RSS: ${base}/feed.xml, as Atom: ${base}/feed.atom
- Maintenance as iCalendar: ${base}/maintenance.ics
- MCP endpoint (Streamable HTTP, POST JSON-RPC, tools get_status, list_incidents, get_error_budget): ${base}/mcp
- Badge: ${base}/badge.svg
- The page for people: ${base}/
- Past incidents by month, for people: ${base}/history; each incident at ${base}/incidents/<id>

## Monitors

${monitors || "- None yet"}

## How to read status.json

page.status is one of operational, degraded, partial, major or unknown (a page whose monitors are down from some regions only is partial); page.stale is true when checks have stopped arriving, and page.lastCheckedAt says how old the status is. Each monitor has a status of up, slow, down or unknown, a since time, lastCheckedAt, late, uptime24h as a percentage, latencyMs24h, the median response time from the regions the page counts, and downFrom, the regions it is down from while it is up in others. A monitor with a vendor follows that vendor's status page and does not count toward page.status. incidents holds what is open; maintenance holds what is in progress or planned within the next week. Times in both are epoch milliseconds.
`;
  return new Response(text, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": cacheFor(page, 300),
    },
  });
}

/** The visitor-facing base for a /s/[slug] request. */
export function slugBase(slug: string): string {
  return `${env.appUrl}/s/${slug}`;
}

/** The visitor-facing base for a request on a page hostname. */
export function hostBase(host: string): string {
  const protocol = env.appUrl.startsWith("https") ? "https" : "http";
  return `${protocol}://${host}`;
}
