import { env } from "./env";

/** Where the page is served: a subdomain when we have a root domain, else a path. */
export function publicPageUrl(slug: string): string {
  const root = env.rootDomain;
  if (root) {
    const protocol = env.appUrl.startsWith("https") ? "https" : "http";
    return `${protocol}://${slug}.${root}`;
  }
  return `${env.appUrl}/s/${slug}`;
}

/** The hostname a request came in on, without the port, lowercased. */
export function hostOf(hostHeader: string | null): string | null {
  if (!hostHeader) return null;
  return hostHeader.split(":")[0].toLowerCase();
}

/**
 * Turns a request Host into the slug of the page it names, when the host is
 * <slug>.<root domain>. Any other host (a custom domain) returns null and
 * must be looked up in the database.
 */
export function slugFromHost(host: string): string | null {
  const root = env.rootDomain;
  if (!root || !host.endsWith(`.${root}`)) return null;
  const label = host.slice(0, -(root.length + 1));
  return label.includes(".") ? null : label;
}

/** A hostname label list: letters, digits and hyphens, dots between. */
const HOSTNAME_PATTERN =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeDomain(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/\.$/, "");
}

/** Why a hostname cannot be a page's custom domain, or null when it can. */
export function domainProblem(domain: string): string | null {
  if (!HOSTNAME_PATTERN.test(domain))
    return "Enter a hostname such as status.example.com.";
  const root = env.rootDomain;
  if (root && (domain === root || domain.endsWith(`.${root}`)))
    return `Addresses under ${root} are assigned, not custom.`;
  const own = [env.appHost, new URL(env.appUrl).host];
  if (own.some((host) => host.toLowerCase().split(":")[0] === domain))
    return "That is this app's own address.";
  return null;
}

export interface PageAddress {
  slug: string;
  customDomain: string | null;
}

/** Whether a page is served on its own domain: it has one. */
export function customDomainServed(
  page: PageAddress,
): page is PageAddress & { customDomain: string } {
  return page.customDomain !== null;
}

/** The address to show and link for a page: its own domain once that works. */
export function pageUrl(page: PageAddress): string {
  if (customDomainServed(page)) return `https://${page.customDomain}`;
  return publicPageUrl(page.slug);
}

/**
 * Whether the sitemap lists a page: not asking search engines to stay
 * away, and not behind a password or a sign-in.
 */
export function inSitemap(page: {
  noindex: boolean;
  passwordHash: string | null;
  isPrivate: boolean;
}): boolean {
  return !page.noindex && page.passwordHash === null && !page.isPrivate;
}
