/**
 * Reading what people type where an address goes. Shared by the monitor
 * parser and the form, which shows what will be saved before it is.
 */

/**
 * Whether an address names its scheme: "http:", "mailto:". A colon before
 * a digit is a port ("example.com:8080"), not a scheme.
 */
export const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d)/i;

/**
 * "example.com/health" is taken to mean https://example.com/health. An
 * address that names any scheme is left as typed, to be judged as it is.
 */
export function withScheme(url: string): string {
  const trimmed = url.trim();
  if (trimmed === "" || HAS_SCHEME.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/** The host an address names, or "" when it names none. */
export function hostnameOf(address: string): string {
  if (address.trim() === "") return "";
  try {
    return new URL(withScheme(address)).hostname;
  } catch {
    return "";
  }
}

/** Second-level names under which the name before them is the site's. */
const TWO_PART = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "co.za",
  "com.br",
  "com.mx",
  "co.in",
  "co.kr",
  "com.cn",
  "com.tr",
]);

/**
 * What a site is called, from its address: "api.northwind.com" is
 * Northwind, "shop.acme.co.uk" is Acme. Empty for an IP address or no
 * host at all.
 */
export function siteName(address: string): string {
  const host = hostnameOf(address).toLowerCase();
  if (host === "" || /^[\d.]+$/.test(host) || host.includes(":")) return "";
  const labels = host.split(".").filter((l) => l !== "" && l !== "www");
  if (labels.length === 0) return "";
  const last2 = labels.slice(-2).join(".");
  const name =
    labels.length >= 3 && TWO_PART.has(last2)
      ? labels[labels.length - 3]
      : labels.length >= 2
        ? labels[labels.length - 2]
        : labels[0];
  return name.charAt(0).toUpperCase() + name.slice(1);
}
