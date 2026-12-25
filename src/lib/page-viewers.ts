import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { BlockList, isIP } from "node:net";
import { and, eq, lt, sql } from "drizzle-orm";
import type { Db } from "@/db";
import { getDrizzle } from "@/db";
import { member, pageViewer, pageViewerToken, user } from "@/db/schema";
import { EMAIL_SHAPE } from "./email-shape";
import { env } from "./env";
import { domainsOf, teamProvider } from "./sso";

/*
 * Private pages. Only the people the owner allows see the page: the
 * addresses on its list, any address at its email domains, and the team's
 * own members. A visitor enters their address and gets a link by email;
 * the link, opened on the address they came in on, sets a cookie for 30
 * days. Everything the page serves (feeds, badge, widget data, MCP) asks
 * for that cookie or the page's key, as a password-protected page does.
 * Networks can open the page without signing in, and viewers can sign in
 * through the team's single sign-on. A new viewer secret signs
 * everyone out and changes the key.
 */

export interface PrivatePage {
  id: string;
  userId: string;
  isPrivate: boolean;
  viewerSecret: string | null;
  viewerDomains: string[];
  viewerNetworks: string[];
}

export const VIEWER_DAYS = 30;
/** The most addresses one page lists. */
export const MAX_VIEWERS = 1000;
export const NETWORK_HOURS = 12;
export const LINK_MINUTES = 15;
/** Whom a cookie opened from one of the page's networks names. */
export const NETWORK = "network";

export function newViewerSecret(): string {
  return randomBytes(24).toString("base64url");
}

/**
 * The cookie that keeps a viewer signed in. Its name starts like the
 * password cookie's, which the edge cache rule and src/proxy.ts pass by,
 * so what a viewer sees is never cached for anyone else.
 */
export function viewerCookieName(pageId: string): string {
  return `statoss_unlock_viewer_${pageId}`;
}

export function normalEmail(email: string): string {
  return email.trim().toLowerCase();
}

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1);
}

/** Anyone can have an address at these, so they cannot open a page. */
const OPEN_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "gmx.net",
  "gmx.de",
  "mail.com",
  "yandex.com",
  "zoho.com",
]);

const DOMAIN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Email domains from the settings form: one per line, or apart by commas or spaces. */
export function parseDomains(
  text: string,
): { domains: string[] } | { error: string } {
  const found = new Set<string>();
  for (const raw of text.split(/[\s,]+/)) {
    const domain = raw.trim().toLowerCase().replace(/^@/, "");
    if (!domain) continue;
    if (!DOMAIN.test(domain)) return { error: `${raw} is not a domain.` };
    if (OPEN_DOMAINS.has(domain))
      return {
        error: `Anyone can have an address at ${domain}. Add those people one by one.`,
      };
    found.add(domain);
  }
  if (found.size > 20) return { error: "At most 20 domains." };
  return { domains: [...found] };
}

/** The widest ranges a page takes: anything wider is a provider, not an office. */
const WIDEST = { 4: 16, 6: 32 } as const;

/** An IPv6 address as its eight 16-bit groups. */
function groupsOf(address: string): number[] {
  let text = address;
  // A dotted IPv4 tail ("::ffff:203.0.113.9") is the last two groups.
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number);
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = rest === undefined ? [] : rest ? rest.split(":") : [];
  const fill = rest === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array(fill).fill("0"), ...right].map((g) =>
    parseInt(g, 16),
  );
}

/**
 * An IPv6 entry that reaches into the space where IPv4 addresses are
 * written as IPv6 (the first 80 bits zero): as IPv4 when it is one
 * mapped address or range, or null when it would reach past that.
 */
function mappedEntry(
  address: string,
  size: number,
): { address: string; size: number } | null | undefined {
  const g = groupsOf(address);
  const zeroTo80 = g.slice(0, 5).every((x) => x === 0);
  if (!zeroTo80 && size >= 80) return undefined;
  // Any range that holds the first 80 bits zero contains mapped addresses.
  const covered = Math.min(size, 80);
  let bits = 0;
  for (const x of g) {
    for (let i = 15; i >= 0 && bits < covered; i--, bits++)
      if ((x >> i) & 1) return undefined;
    if (bits >= covered) break;
  }
  if (g[5] === 0xffff && size >= 96)
    return {
      address: `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`,
      size: size - 96,
    };
  return null;
}

/** Addresses and CIDR ranges from the settings form. */
export function parseNetworks(
  text: string,
): { networks: string[] } | { error: string } {
  const found = new Set<string>();
  for (const raw of text.split(/[\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    const [given, prefix] = entry.split("/");
    let address = given;
    let family = isIP(address);
    const bits = family === 6 ? 128 : 32;
    let size = prefix === undefined ? bits : Number(prefix);
    if (
      family === 0 ||
      !Number.isInteger(size) ||
      (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) ||
      size > bits
    )
      return { error: `${raw} is not an address or a range.` };
    // IPv4 written as IPv6 is taken as IPv4 and held to IPv4's limits.
    if (family === 6) {
      const mapped = mappedEntry(address, size);
      if (mapped === null)
        return { error: `${raw} is not an address or a range.` };
      if (mapped) {
        address = mapped.address;
        size = mapped.size;
        family = 4;
      }
    }
    if (size < WIDEST[family as 4 | 6])
      return {
        error: `${raw} is too wide. Use /${WIDEST[family as 4 | 6]} or narrower.`,
      };
    found.add(
      size === (family === 6 ? 128 : 32) ? address : `${address}/${size}`,
    );
  }
  if (found.size > 50) return { error: "At most 50 addresses and ranges." };
  return { networks: [...found] };
}

export function inNetworks(networks: string[], given: string | null): boolean {
  // An IPv4 visitor can arrive written as IPv6 ("::ffff:203.0.113.9").
  const address = given?.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");
  const family = address ? isIP(address) : 0;
  if (!address || family === 0 || networks.length === 0) return false;
  const list = new BlockList();
  for (const entry of networks) {
    const [base, prefix] = entry.split("/");
    const type = isIP(base) === 6 ? "ipv6" : "ipv4";
    if (prefix === undefined) list.addAddress(base, type);
    else list.addSubnet(base, Number(prefix), type);
  }
  return list.check(address, family === 6 ? "ipv6" : "ipv4");
}

/** Whether a request from this address opens the page by its networks. */
export function networkOpens(
  page: Pick<PrivatePage, "userId" | "viewerNetworks">,
  address: string | null,
): boolean {
  return (
    page.viewerNetworks.length > 0 &&
    true &&
    inNetworks(page.viewerNetworks, address)
  );
}

/**
 * mayView for many addresses at once: the page's list and the team's
 * addresses are read once, and each address is matched in memory.
 */
export function viewerMatcher(
  db: Db,
  page: Pick<PrivatePage, "id" | "userId" | "viewerDomains">,
): (email: string) => boolean {
  const listed = new Set(
    db
      .select({ email: pageViewer.email })
      .from(pageViewer)
      .where(eq(pageViewer.pageId, page.id))
      .all()
      .map((r) => normalEmail(r.email)),
  );
  const team = new Set(
    db
      .select({ email: user.email })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, page.userId))
      .all()
      .map((r) => normalEmail(r.email)),
  );
  return (email) => {
    const address = normalEmail(email);
    if (!EMAIL_SHAPE.test(address)) return false;
    return (
      page.viewerDomains.includes(domainOf(address)) ||
      listed.has(address) ||
      team.has(address)
    );
  };
}

/**
 * Whether an address may see the page: on its list, at one of its
 * domains, or a member of the team.
 */
export function mayView(
  db: Db,
  page: Pick<PrivatePage, "id" | "userId" | "viewerDomains">,
  email: string,
): boolean {
  const address = normalEmail(email);
  if (!EMAIL_SHAPE.test(address)) return false;
  if (page.viewerDomains.includes(domainOf(address))) return true;
  const listed = db
    .select({ id: pageViewer.id })
    .from(pageViewer)
    .where(and(eq(pageViewer.pageId, page.id), eq(pageViewer.email, address)))
    .get();
  if (listed) return true;
  return (
    db
      .select({ id: member.id })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(member.organizationId, page.userId),
          sql`lower(${user.email}) = ${address}`,
        ),
      )
      .get() !== undefined
  );
}

function signature(
  page: Pick<PrivatePage, "id" | "viewerSecret">,
  who: string,
  expiresAt: number,
): string {
  return createHmac("sha256", env.authSecret)
    .update(`viewer:${page.id}:${page.viewerSecret ?? ""}:${who}:${expiresAt}`)
    .digest("base64url")
    .slice(0, 43);
}

/** The cookie's value: whom it signs in, until when, and the signature. */
export function viewerCookieValue(
  page: Pick<PrivatePage, "id" | "viewerSecret">,
  who: string,
  expiresAt: number,
): string {
  return `${Buffer.from(who).toString("base64url")}.${expiresAt}.${signature(page, who, expiresAt)}`;
}

function readCookie(
  page: Pick<PrivatePage, "id" | "viewerSecret">,
  value: string | null | undefined,
  now: number,
): string | null {
  if (!value || !page.viewerSecret) return null;
  const [encoded, at, mac] = value.split(".");
  const expiresAt = Number(at);
  if (!encoded || !mac || !Number.isSafeInteger(expiresAt) || expiresAt <= now)
    return null;
  const who = Buffer.from(encoded, "base64url").toString();
  const expected = Buffer.from(signature(page, who, expiresAt));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;
  return who;
}

/**
 * Whom a request's cookie signs in to a private page, while they may still
 * see it: their address, NETWORK, or null for nobody.
 */
export function viewerOf(
  page: PrivatePage,
  cookie: string | null | undefined,
  address: string | null,
  now: number = Date.now(),
  db: Db = getDrizzle(),
): string | null {
  if (!page.isPrivate) return null;
  const who = readCookie(page, cookie, now);
  if (who === null) return null;
  if (who === NETWORK) return networkOpens(page, address) ? NETWORK : null;
  return mayView(db, page, who) ? who : null;
}

/** Reads one cookie out of a raw Cookie header. */
export function cookieFrom(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** The Set-Cookie that signs a viewer in: 30 days, or 12 hours from a network. */
export function viewerCookie(
  page: Pick<PrivatePage, "id" | "viewerSecret">,
  who: string,
  secure: boolean,
  now: number = Date.now(),
): string {
  const seconds =
    who === NETWORK ? NETWORK_HOURS * 3600 : VIEWER_DAYS * 24 * 3600;
  return [
    `${viewerCookieName(page.id)}=${viewerCookieValue(page, who, now + seconds * 1000)}`,
    "Path=/",
    `Max-Age=${seconds}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

export function viewerCookieCleared(pageId: string, secure: boolean): string {
  return [
    `${viewerCookieName(pageId)}=`,
    "Path=/",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/** A one-time token into the page for an address, kept only as a hash. */
export function mintViewerToken(
  db: Db,
  pageId: string,
  email: string,
  now: number,
  minutes: number = LINK_MINUTES,
): string {
  const token = randomBytes(24).toString("base64url");
  db.insert(pageViewerToken)
    .values({
      tokenHash: hashToken(token),
      pageId,
      email: normalEmail(email),
      expiresAt: new Date(now + minutes * 60_000),
    })
    .run();
  return token;
}

/** Spends a token: the address it was made for, or null. */
export function takeViewerToken(
  db: Db,
  pageId: string,
  token: string,
  now: number,
): string | null {
  if (!token) return null;
  const row = db
    .delete(pageViewerToken)
    .where(
      and(
        eq(pageViewerToken.tokenHash, hashToken(token)),
        eq(pageViewerToken.pageId, pageId),
      ),
    )
    .returning()
    .get();
  if (!row || row.expiresAt.getTime() <= now) return null;
  return row.email;
}

/** Every link and hand-over into a page not yet spent, gone. */
export function forgetViewerTokens(db: Db, pageId: string): void {
  db.delete(pageViewerToken).where(eq(pageViewerToken.pageId, pageId)).run();
}

export function pruneViewerTokens(db: Db, now: number): number {
  return db
    .delete(pageViewerToken)
    .where(lt(pageViewerToken.expiresAt, new Date(now)))
    .run().changes;
}

/** Notes when someone on the list last signed in. */
export function noteSignIn(
  db: Db,
  pageId: string,
  email: string,
  now: number,
): void {
  db.update(pageViewer)
    .set({ lastSignedInAt: new Date(now) })
    .where(and(eq(pageViewer.pageId, pageId), eq(pageViewer.email, email)))
    .run();
}

/**
 * The team's single sign-on connection for an address, when one is
 * live for its domain: such a viewer signs in there
 * instead of by email.
 */
export function viewerSsoProvider(
  db: Db,
  page: Pick<PrivatePage, "userId">,
  email: string,
): string | null {
  const provider = teamProvider(db, page.userId);
  if (provider?.status !== "active") return null;
  return domainsOf(provider).includes(domainOf(normalEmail(email)))
    ? provider.providerId
    : null;
}

/**
 * Binds the sign-in to the browser that started it: ./route sets a cookie
 * with a random value and puts the same value in the way back, and ./back
 * hands over only when both are there and agree. Someone who is merely
 * signed in to StatOSS cannot open ./back and be handed a page.
 */
export const VIEWER_SSO_COOKIE = "statoss_viewer_sso";

export function newViewerSsoNonce(): string {
  return randomBytes(18).toString("base64url");
}

export function viewerSsoCookie(nonce: string, secure: boolean): string {
  return [
    `${VIEWER_SSO_COOKIE}=${nonce}`,
    // /api, so it reaches the identity provider's answer too, which a
    // SAML provider posts from its own site: SameSite=None on https.
    "Path=/api",
    `Max-Age=${15 * 60}`,
    "HttpOnly",
    ...(secure ? ["SameSite=None", "Secure"] : ["SameSite=Lax"]),
  ].join("; ");
}

export function viewerSsoCookieCleared(secure: boolean): string {
  return [
    `${VIEWER_SSO_COOKIE}=`,
    "Path=/api",
    "Max-Age=0",
    "HttpOnly",
    ...(secure ? ["SameSite=None", "Secure"] : ["SameSite=Lax"]),
  ].join("; ");
}

/** Whether the way back carries the nonce this browser's cookie holds. */
export function viewerSsoNonceMatches(
  request: Request,
  given: string | null,
): boolean {
  const held = viewerSsoNonce(request.headers);
  if (!held || !given) return false;
  const a = Buffer.from(held);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The nonce of a viewer's sign-in in flight in this browser, or null. */
export function viewerSsoNonce(headers: Headers | undefined): string | null {
  return cookieFrom(headers?.get("cookie") ?? null, VIEWER_SSO_COOKIE);
}
