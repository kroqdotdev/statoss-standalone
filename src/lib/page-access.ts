import {
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { env } from "./env";
import { cookieFrom, viewerCookieName, viewerOf } from "./page-viewers";
import { edgeClientAddress } from "./trusted-proxies";

/**
 * Password-protected pages. One shared password per page, kept as a scrypt
 * hash. A visitor who knows it gets a cookie holding the page's token; the
 * same token works as ?key= on status.json, the badge, the feeds and the
 * widget, so an embed can live behind the password too. The token is an
 * HMAC over the page id and the hash, so changing or removing the password
 * turns every old cookie and key into nothing. A page from config.yaml can
 * also have a key its owner chose (embedKey), which lasts.
 *
 * A private page (src/lib/page-viewers.ts) is locked the same way, with
 * each viewer's own cookie in place of the password's; its key is an HMAC
 * over the page id and its viewer secret.
 */

const SCRYPT_N = 16384;
const KEY_BYTES = 32;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("base64url");
  const hash = scryptSync(password.normalize("NFKC"), salt, KEY_BYTES, {
    N: SCRYPT_N,
  }).toString("base64url");
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = scryptSync(password.normalize("NFKC"), salt, expected.length, {
    N: SCRYPT_N,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface LockablePage {
  id: string;
  userId: string;
  passwordHash: string | null;
  /** The owner's own ?key=, from config.yaml. */
  embedKey: string | null;
  isPrivate: boolean;
  viewerSecret: string | null;
  viewerDomains: string[];
  viewerNetworks: string[];
}

export function isLocked(
  page: Pick<LockablePage, "passwordHash" | "isPrivate">,
): boolean {
  return page.isPrivate || page.passwordHash !== null;
}

/** The value a cookie or ?key= has to carry to open the page. */
export function pageToken(
  page: Pick<
    LockablePage,
    "id" | "passwordHash" | "isPrivate" | "viewerSecret"
  >,
): string {
  return createHmac("sha256", env.authSecret)
    .update(
      page.isPrivate
        ? `${page.id}:viewers:${page.viewerSecret ?? ""}`
        : `${page.id}:${page.passwordHash ?? ""}`,
    )
    .digest("base64url")
    .slice(0, 43);
}

export function unlockCookieName(pageId: string): string {
  return `statoss_unlock_${pageId}`;
}

function tokenMatches(
  page: Pick<
    LockablePage,
    "id" | "passwordHash" | "isPrivate" | "viewerSecret"
  >,
  candidate: string | null,
): boolean {
  if (!candidate) return false;
  const expected = Buffer.from(pageToken(page));
  const given = Buffer.from(candidate);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Whether ?key= opens the page: its token, or the key its owner chose. */
function keyOpens(
  page: Pick<
    LockablePage,
    "id" | "passwordHash" | "isPrivate" | "viewerSecret" | "embedKey"
  >,
  key: string | null,
): boolean {
  if (tokenMatches(page, key)) return true;
  if (!key || !page.embedKey) return false;
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(key), digest(page.embedKey));
}

/** Reads one cookie out of a raw Cookie header. */
function cookieValue(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

/**
 * Whether a request may see a page: it is open, or it carries the page's
 * token in the key parameter, or the unlock cookie of a password page or
 * the cookie of someone a private page still allows.
 */
export function requestUnlocked(page: LockablePage, request: Request): boolean {
  if (!isLocked(page)) return true;
  const key = new URL(request.url).searchParams.get("key");
  if (keyOpens(page, key)) return true;
  if (page.isPrivate) return requestViewer(page, request) !== null;
  return tokenMatches(
    page,
    cookieValue(request.headers.get("cookie"), unlockCookieName(page.id)),
  );
}

/** Who a request is signed in to a private page as, or null. */
export function requestViewer(
  page: LockablePage,
  request: Request,
): string | null {
  return viewerOf(
    page,
    cookieFrom(request.headers.get("cookie"), viewerCookieName(page.id)),
    edgeClientAddress(request.headers),
  );
}

/** The same, for a Server Component that has the cookie store and the query. */
export function viewerUnlocked(
  page: Pick<
    LockablePage,
    "id" | "passwordHash" | "isPrivate" | "viewerSecret" | "embedKey"
  >,
  cookie: string | undefined,
  key: string | string[] | undefined,
): boolean {
  if (!isLocked(page)) return true;
  if (typeof key === "string" && keyOpens(page, key)) return true;
  return tokenMatches(page, cookie ?? null);
}

/** The Set-Cookie value that opens a page for a month. */
export function unlockCookie(page: LockablePage, secure: boolean): string {
  return [
    `${unlockCookieName(page.id)}=${pageToken(page)}`,
    "Path=/",
    `Max-Age=${30 * 24 * 60 * 60}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
